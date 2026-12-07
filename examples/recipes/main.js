"use strict";

// Example service embedding tsbox for Node: a small recipe API exposed to
// sandboxed TypeScript with role-based access, mounted under /v1/code next
// to the service's own routes. The same service as examples/recipes in
// tsbox-go. Run:  node examples/recipes/main.js [-addr 127.0.0.1:8081]
//
//   curl -s localhost:8081/v1/code/api.d.ts -H 'X-User: alice'
//   curl -s localhost:8081/v1/code/execute -H 'X-User: vera' \
//     -d '{"code":"const r = await api.getRecipe({ id: input.id }); return r.name;","input":{"id":"r1"}}'

const http = require("node:http");
const tsbox = require("../../lib");

const { t } = tsbox;

// ---- Domain types: these become the TypeScript interfaces the model sees ----

const Ingredient = t.struct("Ingredient", {
  name: t.string(),
  quantity: t.number(),
  unit: { type: t.string(), doc: "g, ml or pcs" },
});

const Recipe = t.struct("Recipe", {
  id: t.string(),
  name: t.string(),
  servings: t.int(),
  ingredients: t.array(Ingredient),
});

const SearchInput = t.struct("SearchInput", {
  query: { type: t.string(), doc: "Case-insensitive substring of the recipe name" },
  limit: { type: t.int(), optional: true },
});

const IDInput = t.struct("IDInput", { id: t.string() });

const PriceOutput = t.struct("PriceOutput", {
  ingredient: t.string(),
  pricePerKg: t.number(),
  currency: t.string(),
});

const NameInput = t.struct("NameInput", { name: t.string() });

const UpdateServingsInput = t.struct("UpdateServingsInput", { id: t.string(), servings: t.int() });

const CreateRecipeInput = t.struct("CreateRecipeInput", {
  name: t.string(),
  servings: t.int(),
  ingredients: t.array(Ingredient),
});

const OK = t.struct("OK", { ok: t.bool() });

// ---- In-memory store ----

function newStore() {
  return {
    nextID: 3,
    recipes: new Map([
      ["r1", { id: "r1", name: "Tomato soup", servings: 4, ingredients: [{ name: "tomato", quantity: 800, unit: "g" }, { name: "onion", quantity: 1, unit: "pcs" }] }],
      ["r2", { id: "r2", name: "Mushroom risotto", servings: 2, ingredients: [{ name: "rice", quantity: 200, unit: "g" }, { name: "mushroom", quantity: 250, unit: "g" }] }],
    ]),
  };
}

function buildRegistry(s) {
  const reg = tsbox.newRegistry();

  tsbox.register(reg, { name: "searchRecipes", requires: "recipes:read", doc: "Find recipes whose name contains the query.", input: SearchInput, output: t.array(Recipe) },
    async (ctx, input) => {
      const out = [];
      for (const r of s.recipes.values()) {
        if (r.name.toLowerCase().includes(input.query.toLowerCase())) out.push(r);
        if (input.limit > 0 && out.length >= input.limit) break;
      }
      return out;
    });

  tsbox.register(reg, { name: "getRecipe", requires: "recipes:read", doc: "Get a recipe by id.", input: IDInput, output: Recipe },
    async (ctx, input) => {
      const r = s.recipes.get(input.id);
      if (!r) throw new Error(`recipe ${JSON.stringify(input.id)} not found`);
      return r;
    });

  // Holds a credential the sandboxed code never sees.
  const pricingAPIKey = "example-pricing-credential"; // placeholder; load from your secret store
  tsbox.register(reg, { name: "getIngredientPrice", requires: "prices:read", doc: "Current market price for an ingredient.", input: NameInput, output: PriceOutput },
    async (ctx, input) => {
      void pricingAPIKey; // would be sent to the pricing service here
      return { ingredient: input.name, pricePerKg: input.name.length * 0.7, currency: "EUR" };
    });

  tsbox.register(reg, { name: "updateServings", requires: "recipes:update", doc: "Change the number of servings of a recipe.", input: UpdateServingsInput, output: Recipe },
    async (ctx, input) => {
      if (input.servings < 1 || input.servings > 100) throw new Error("servings must be 1..100");
      const r = s.recipes.get(input.id);
      if (!r) throw new Error(`recipe ${JSON.stringify(input.id)} not found`);
      r.servings = input.servings;
      return r;
    });

  tsbox.register(reg, { name: "createRecipe", requires: "recipes:create", doc: "Create a new recipe.", input: CreateRecipeInput, output: Recipe },
    async (ctx, input) => {
      if (input.name === "") throw new Error("name is required");
      const r = { id: `r${s.nextID++}`, name: input.name, servings: input.servings, ingredients: input.ingredients };
      s.recipes.set(r.id, r);
      return r;
    });

  tsbox.register(reg, { name: "deleteRecipe", requires: "recipes:delete", doc: "Permanently delete a recipe.", input: IDInput, output: OK },
    async (ctx, input) => {
      const p = tsbox.principalFrom(ctx);
      console.log(`audit: ${p.id} deleted recipe ${input.id}`);
      s.recipes.delete(input.id);
      return { ok: true };
    });

  return reg;
}

// Roles: read-only, partial write, full access.
const policy = {
  viewer: ["recipes:read"],
  editor: ["recipes:read", "recipes:update", "prices:read"],
  admin: ["*"],
};

// Stand-in for real authentication (session, JWT, ...). Never trust roles
// sent by the client.
const users = {
  vera: { id: "vera", roles: ["viewer"] },
  eddie: { id: "eddie", roles: ["editor"] },
  alice: { id: "alice", roles: ["admin"] },
};

function authenticate(req) {
  const p = Object.prototype.hasOwnProperty.call(users, req.headers["x-user"] || "") ? users[req.headers["x-user"]] : null;
  if (!p) throw new Error("unknown user");
  return p;
}

async function main() {
  const i = process.argv.indexOf("-addr");
  const addr = i >= 0 ? process.argv[i + 1] : "127.0.0.1:8081";
  const [host, port] = [addr.slice(0, addr.lastIndexOf(":")), Number(addr.slice(addr.lastIndexOf(":") + 1))];

  const sb = await tsbox.newSandbox(buildRegistry(newStore()), policy, tsbox.defaultConfig());
  const code = tsbox.httpapi.newHandler(sb, {
    authenticate,
    onResult: (req, p, res) => {
      console.log(`exec user=${p.id} script=${res.scriptId || ""} calls=${res.hostCalls} ${res.durationMs.toFixed(2)}ms err=${JSON.stringify((res.error || "").split("\n")[0])}`);
    },
  });
  const codeRoutes = code.mount("/v1/code"); // any prefix you like

  const server = http.createServer((req, res) => {
    if (codeRoutes(req, res)) return;
    if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("ok\n");
    }
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" });
    res.end("404 page not found\n");
  });
  server.listen(port, host, () => console.log("listening on " + addr));
  const stop = () => { server.close(); sb.close().then(() => process.exit(0)); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

module.exports = { buildRegistry, newStore, policy, users };

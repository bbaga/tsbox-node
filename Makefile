# tsbox-node follows tsbox (Go) at the commit in TSBOX_COMMIT: the engine is
# built from that commit's engine/build.sh, and the parity tests run that
# commit's Go example service next to the Node one.
#
# Use an existing checkout instead of cloning:  make test TSBOX_DIR=../tsbox

TSBOX_COMMIT := $(shell cat TSBOX_COMMIT)
TSBOX_REPO   := https://github.com/bbaga/tsbox.git
TSBOX_DIR    ?= .cache/tsbox
ENGINE       := $(abspath $(TSBOX_DIR))/engine/build/tsbox-engine.wasm
SHA256 = $$( (sha256sum $(1) 2>/dev/null || shasum -a 256 $(1)) | cut -d' ' -f1)

.PHONY: test test-unit engine engine-hash tsbox clean

## test: unit, end-to-end and Go/Node parity tests (builds the engine if needed)
test: node_modules $(ENGINE)
	TSBOX_ENGINE_PATH=$(ENGINE) TSBOX_ENGINE_SHA256=$(call SHA256,$(ENGINE)) TSBOX_GO_DIR=$(abspath $(TSBOX_DIR)) \
		node --test "test/*.test.js"

## test-unit: pure logic; needs no engine and no Go
test-unit: node_modules
	node --test test/unit.test.js

## engine: build tsbox-engine.wasm from the pinned tsbox commit
engine: $(ENGINE)
$(ENGINE): | tsbox
	$(TSBOX_DIR)/engine/build.sh $(ENGINE)

## engine-hash: print the engine's sha256 (what TSBOX_ENGINE_SHA256 should be)
engine-hash: $(ENGINE)
	@echo $(call SHA256,$(ENGINE))

## tsbox: check out the pinned tsbox commit (skipped for a TSBOX_DIR you provide)
tsbox:
	@if [ "$(TSBOX_DIR)" = ".cache/tsbox" ]; then \
		[ -d $(TSBOX_DIR)/.git ] || git clone -q $(TSBOX_REPO) $(TSBOX_DIR); \
		git -C $(TSBOX_DIR) fetch -q origin && git -C $(TSBOX_DIR) checkout -q --detach $(TSBOX_COMMIT); \
	fi

node_modules: package-lock.json
	npm ci --no-audit --no-fund
	@touch node_modules

clean:
	rm -rf .cache node_modules

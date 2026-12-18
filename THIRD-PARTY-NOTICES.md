# 第三方组件与许可

本文件由 `license-checker-rseidelsohn`（npm）与 `cargo metadata`（Rust）生成，列出分发态（生产依赖）使用的第三方组件与许可。
完整许可文本：Server 生产镜像由构建脚本收集到 `dist/licenses/`；其他组件随依赖包（npm 的 `node_modules/<包名>/LICENSE*`、Cargo registry 的包目录）。本文件不逐条复制。

Server 运行时 Bun（版本见 `.mise.toml`）按 MIT 分发；完整许可见 `server/scripts/bun-license.md`，镜像内为 `dist/licenses/bun/LICENSE.md`。

手机服务端内置 Meilisearch（版本见 `deploy/meilisearch-android/version.txt`，community 构建，未启用 `enterprise` feature）按 MIT 分发；完整许可见 `deploy/meilisearch-android/LICENSE.md`，安装后随 runtime 位于 `usr/share/licenses/meilisearch/LICENSE.md`。

手机服务端内置 PP-OCRv6（PaddleOCR）det/rec 模型（Apache-2.0），随 runtime 位于 `usr/share/vision/models/`，许可文本在 `usr/share/licenses/ppocr/LICENSE`。RapidOCR 只用于开发期对照，不进包。

手机服务端内置 ccusage（版本见 `deploy/android-runtime/packages.lock.json`），按 MIT 分发；完整许可文本随 runtime 位于 `usr/share/licenses/ccusage/LICENSE`。

手机服务端内置 IANA 时区数据（Debian `tzdata` 包，公共领域），随 runtime 位于 `usr/share/zoneinfo/`；`TZDIR` 指向该目录。

生成命令：

```bash
npx --yes license-checker-rseidelsohn --json --production --start server
npx --yes license-checker-rseidelsohn --json --production --start webapp
npx --yes license-checker-rseidelsohn --json --production --start daemon
cargo metadata --format-version 1 --manifest-path daemon/desktop/src-tauri/Cargo.toml --features gui
cargo metadata --format-version 1 --manifest-path daemon/desktop/protocol/Cargo.toml
```

同名同版本的组件只列一次。

## npm 依赖（703 个）

### MIT（586）

- `@antfu/install-pkg@1.1.0`
- `@anthropic-ai/sdk@0.112.5`
- `@babel/runtime@7.29.2`
- `@borewit/text-codec@0.2.2`
- `@braintree/sanitize-url@7.1.2`
- `@capacitor-community/safe-area@8.0.1`
- `@capacitor/android@8.6.0`
- `@capacitor/app@8.1.0`
- `@capacitor/cli@8.6.0`
- `@capacitor/clipboard@8.0.1`
- `@capacitor/core@8.6.0`
- `@capacitor/file-transfer@2.0.5`
- `@capacitor/filesystem@8.1.3`
- `@capacitor/inappbrowser@4.0.0`
- `@capacitor/ios@8.6.0`
- `@capacitor/network@8.0.1`
- `@capacitor/preferences@8.0.1`
- `@date-fns/tz@1.5.0`
- `@floating-ui/core@1.7.5`
- `@floating-ui/dom@1.7.6`
- `@floating-ui/react-dom@2.1.8`
- `@floating-ui/utils@0.2.11`
- `@hono/node-server@2.1.6`
- `@iconify/types@2.0.0`
- `@iconify/utils@3.1.3`
- `@ionic/cli-framework-output@2.2.8`
- `@ionic/utils-array@2.1.6`
- `@ionic/utils-fs@3.1.7`
- `@ionic/utils-object@2.1.6`
- `@ionic/utils-process@2.1.12`
- `@ionic/utils-stream@3.1.7`
- `@ionic/utils-subprocess@3.0.1`
- `@ionic/utils-terminal@2.3.5`
- `@jvmr/pptx-to-html@1.1.2`
- `@mermaid-js/parser@1.2.1`
- `@modelcontextprotocol/sdk@1.32.2`
- `@napi-rs/canvas-linux-x64-gnu@0.1.100`
- `@napi-rs/canvas-linux-x64-musl@0.1.100`
- `@napi-rs/canvas@0.1.100`
- `@opencode-ai/sdk@1.18.21`
- `@opencode/client@2.6.3`
- `@opencode/protocol@2.6.3`
- `@opencode/schema@2.6.3`
- `@radix-ui/number@1.1.3`
- `@radix-ui/primitive@1.1.4`
- `@radix-ui/primitive@1.2.0`
- `@radix-ui/react-arrow@1.1.10`
- `@radix-ui/react-avatar@1.1.12`
- `@radix-ui/react-checkbox@1.3.5`
- `@radix-ui/react-collection@1.2.0`
- `@radix-ui/react-compose-refs@1.1.3`
- `@radix-ui/react-compose-refs@1.1.5`
- `@radix-ui/react-context@1.1.4`
- `@radix-ui/react-context@1.3.0`
- `@radix-ui/react-dialog@1.1.16`
- `@radix-ui/react-direction@1.2.0`
- `@radix-ui/react-dismissable-layer@1.1.12`
- `@radix-ui/react-dismissable-layer@1.1.13`
- `@radix-ui/react-focus-guards@1.1.4`
- `@radix-ui/react-focus-scope@1.1.10`
- `@radix-ui/react-focus-scope@1.1.9`
- `@radix-ui/react-id@1.1.2`
- `@radix-ui/react-popover@1.1.17`
- `@radix-ui/react-popper@1.3.1`
- `@radix-ui/react-portal@1.1.11`
- `@radix-ui/react-portal@1.1.12`
- `@radix-ui/react-presence@1.1.6`
- `@radix-ui/react-primitive@2.1.5`
- `@radix-ui/react-primitive@2.1.6`
- `@radix-ui/react-primitive@2.2.0`
- `@radix-ui/react-slider@1.6.1`
- `@radix-ui/react-slot@1.2.5`
- `@radix-ui/react-slot@1.3.0`
- `@radix-ui/react-slot@1.5.0`
- `@radix-ui/react-use-callback-ref@1.1.2`
- `@radix-ui/react-use-controllable-state@1.2.3`
- `@radix-ui/react-use-controllable-state@1.3.0`
- `@radix-ui/react-use-effect-event@0.0.3`
- `@radix-ui/react-use-effect-event@0.0.5`
- `@radix-ui/react-use-escape-keydown@1.1.2`
- `@radix-ui/react-use-is-hydrated@0.1.1`
- `@radix-ui/react-use-layout-effect@1.1.2`
- `@radix-ui/react-use-layout-effect@1.1.4`
- `@radix-ui/react-use-previous@1.1.2`
- `@radix-ui/react-use-rect@1.1.2`
- `@radix-ui/react-use-size@1.1.2`
- `@radix-ui/react-use-size@1.1.5`
- `@radix-ui/rect@1.1.2`
- `@remix-run/route-pattern@0.22.1`
- `@shikijs/core@4.2.0`
- `@shikijs/engine-javascript@4.2.0`
- `@shikijs/engine-oniguruma@4.2.0`
- `@shikijs/langs@4.2.0`
- `@shikijs/primitive@4.2.0`
- `@shikijs/themes@4.2.0`
- `@shikijs/types@4.2.0`
- `@shikijs/vscode-textmate@10.0.2`
- `@stablelib/base64@1.0.1`
- `@standard-schema/spec@1.1.0`
- `@tencent-ai/agent-sdk@0.3.305`
- `@tiptap/core@3.33.0`
- `@tiptap/extension-blockquote@3.33.0`
- `@tiptap/extension-bold@3.33.0`
- `@tiptap/extension-bubble-menu@3.33.0`
- `@tiptap/extension-bullet-list@3.33.0`
- `@tiptap/extension-code-block@3.33.0`
- `@tiptap/extension-code@3.33.0`
- `@tiptap/extension-document@3.33.0`
- `@tiptap/extension-dropcursor@3.33.0`
- `@tiptap/extension-floating-menu@3.33.0`
- `@tiptap/extension-gapcursor@3.33.0`
- `@tiptap/extension-hard-break@3.33.0`
- `@tiptap/extension-heading@3.33.0`
- `@tiptap/extension-horizontal-rule@3.33.0`
- `@tiptap/extension-italic@3.33.0`
- `@tiptap/extension-link@3.33.0`
- `@tiptap/extension-list-item@3.33.0`
- `@tiptap/extension-list-keymap@3.33.0`
- `@tiptap/extension-list@3.33.0`
- `@tiptap/extension-mention@3.33.0`
- `@tiptap/extension-ordered-list@3.33.0`
- `@tiptap/extension-paragraph@3.33.0`
- `@tiptap/extension-strike@3.33.0`
- `@tiptap/extension-text@3.33.0`
- `@tiptap/extension-underline@3.33.0`
- `@tiptap/extensions@3.33.0`
- `@tiptap/pm@3.33.0`
- `@tiptap/react@3.33.0`
- `@tiptap/starter-kit@3.33.0`
- `@tiptap/suggestion@3.33.0`
- `@tokenizer/inflate@0.4.1`
- `@tokenizer/token@0.3.0`
- `@toon-format/toon@4.1.1`
- `@types/d3-array@3.2.2`
- `@types/d3-axis@3.0.6`
- `@types/d3-brush@3.0.6`
- `@types/d3-chord@3.0.6`
- `@types/d3-color@3.1.3`
- `@types/d3-contour@3.0.6`
- `@types/d3-delaunay@6.0.4`
- `@types/d3-dispatch@3.0.7`
- `@types/d3-drag@3.0.7`
- `@types/d3-dsv@3.0.7`
- `@types/d3-ease@3.0.2`
- `@types/d3-fetch@3.0.7`
- `@types/d3-force@3.0.10`
- `@types/d3-format@3.0.4`
- `@types/d3-geo@3.1.0`
- `@types/d3-hierarchy@3.1.7`
- `@types/d3-interpolate@3.0.4`
- `@types/d3-path@3.1.1`
- `@types/d3-polygon@3.0.2`
- `@types/d3-quadtree@3.0.6`
- `@types/d3-random@3.0.3`
- `@types/d3-scale-chromatic@3.1.0`
- `@types/d3-scale@4.0.9`
- `@types/d3-selection@3.0.11`
- `@types/d3-shape@3.1.8`
- `@types/d3-time-format@4.0.3`
- `@types/d3-time@3.0.4`
- `@types/d3-timer@3.0.2`
- `@types/d3-transition@3.0.9`
- `@types/d3-zoom@3.0.8`
- `@types/d3@7.4.3`
- `@types/debug@4.1.13`
- `@types/estree-jsx@1.0.5`
- `@types/estree@1.0.9`
- `@types/fs-extra@8.1.5`
- `@types/geojson@7946.0.16`
- `@types/hast@3.0.4`
- `@types/katex@0.16.8`
- `@types/mdast@4.0.4`
- `@types/ms@2.1.0`
- `@types/node@26.6.11`
- `@types/pg@8.21.0`
- `@types/react-dom@19.2.3`
- `@types/react@19.2.17`
- `@types/slice-ansi@4.0.0`
- `@types/trusted-types@2.0.7`
- `@types/unist@2.0.11`
- `@types/unist@3.0.3`
- `@types/use-sync-external-store@0.0.6`
- `@upsetjs/venn.js@2.0.0`
- `@xmldom/xmldom@0.9.12`
- `accepts@1.3.8`
- `accepts@2.0.0`
- `ajv-formats@3.0.1`
- `ajv@8.20.0`
- `ansi-regex@5.0.1`
- `ansi-styles@4.3.0`
- `archive-codec@1.11.27`
- `aria-hidden@1.2.6`
- `astral-regex@2.0.0`
- `bail@2.0.2`
- `balanced-match@4.0.4`
- `base64-js@1.5.1`
- `body-parser@2.4.0`
- `bplist-creator@0.1.0`
- `bplist-parser@0.3.1`
- `bplist-parser@0.3.2`
- `brace-expansion@5.0.12`
- `buffer-crc32@0.2.13`
- `bun-types@1.4.5`
- `busboy@1.6.0`
- `byte-codec@2.0.2`
- `bytes@3.1.2`
- `call-bind-apply-helpers@1.0.2`
- `call-bound@1.0.4`
- `ccount@2.0.1`
- `character-entities-html4@2.1.0`
- `character-entities-legacy@3.0.0`
- `character-entities@2.0.2`
- `character-reference-invalid@2.0.1`
- `clsx@2.1.1`
- `codex-app-server-client@0.1.5`
- `color-convert@2.0.1`
- `color-name@1.1.4`
- `comma-separated-tokens@2.0.3`
- `commander@12.1.0`
- `commander@15.0.0`
- `commander@7.2.0`
- `content-disposition@1.0.1`
- `content-disposition@2.0.1`
- `content-type@1.0.5`
- `content-type@2.0.0`
- `content-type@2.1.0`
- `cookie-es@3.1.1`
- `cookie-signature@1.2.2`
- `cookie@0.7.2`
- `cookies@0.9.2`
- `copy-to-clipboard@4.0.2`
- `core-util-is@1.0.3`
- `cors@2.8.6`
- `cose-base@1.0.3`
- `cose-base@2.2.0`
- `cross-spawn@7.1.2`
- `csstype@3.2.3`
- `cytoscape-cose-bilkent@4.1.0`
- `cytoscape-fcose@2.2.0`
- `cytoscape@3.34.0`
- `dagre-d3-es@7.0.14`
- `date-fns@4.4.0`
- `dayjs@1.11.21`
- `debug@4.4.3`
- `decode-named-character-reference@1.3.0`
- `deep-equal@1.0.1`
- `define-lazy-prop@2.0.0`
- `delegates@1.0.0`
- `depd@1.1.2`
- `depd@2.0.0`
- `dequal@2.0.3`
- `destroy@1.2.0`
- `detect-node-es@1.1.0`
- `devlop@1.1.0`
- `doc-codec@6.1.24`
- `document-schema.js@7.16.2`
- `dunder-proto@1.0.1`
- `ee-first@1.1.1`
- `effect@4.1.0`
- `emoji-regex@8.0.0`
- `encodeurl@2.0.0`
- `env-paths@2.2.1`
- `es-define-property@1.0.1`
- `es-errors@1.3.0`
- `es-object-atoms@1.1.1`
- `es-toolkit@1.47.0`
- `escape-html@1.0.3`
- `escape-string-regexp@5.0.0`
- `estree-util-is-identifier-name@3.0.0`
- `etag@1.8.1`
- `eventsource-parser@3.0.8`
- `eventsource@3.0.7`
- `express-rate-limit@8.5.2`
- `express@5.3.0`
- `extend@3.0.2`
- `fast-deep-equal@3.1.3`
- `fast-equals@5.4.0`
- `fastdom@1.0.12`
- `fd-slicer@1.1.0`
- `fflate@0.8.3`
- `file-type@22.1.1`
- `finalhandler@2.1.1`
- `forwarded@0.2.0`
- `fresh@0.5.2`
- `fresh@2.0.0`
- `fs-extra@11.3.5`
- `fs-extra@9.1.0`
- `function-bind@1.1.2`
- `get-east-asian-width@1.7.0`
- `get-intrinsic@1.3.0`
- `get-nonce@1.0.1`
- `get-proto@1.0.1`
- `gopd@1.2.0`
- `hachure-fill@0.5.2`
- `has-symbols@1.1.0`
- `hasown@2.0.3`
- `hast-util-from-html-isomorphic@2.0.0`
- `hast-util-from-html@2.0.3`
- `hast-util-from-parse5@8.0.3`
- `hast-util-is-element@3.0.0`
- `hast-util-parse-selector@4.0.0`
- `hast-util-raw@9.1.0`
- `hast-util-sanitize@5.0.2`
- `hast-util-to-html@9.0.5`
- `hast-util-to-jsx-runtime@2.3.6`
- `hast-util-to-parse5@8.0.1`
- `hast-util-to-text@4.0.2`
- `hast-util-whitespace@3.0.0`
- `hastscript@9.0.1`
- `hono@4.13.16`
- `html-url-attributes@3.0.1`
- `html-void-elements@3.0.0`
- `html2canvas-pro@2.6.4`
- `http-assert@1.5.0`
- `http-errors@1.8.1`
- `http-errors@2.0.1`
- `iconv-lite@0.6.3`
- `iconv-lite@0.7.2`
- `iconv-lite@0.7.3`
- `immediate@3.0.6`
- `immer@11.1.8`
- `import-meta-resolve@4.2.0`
- `inline-style-parser@0.2.7`
- `ip-address@10.7.6`
- `ipaddr.js@1.9.1`
- `is-alphabetical@2.0.1`
- `is-alphanumerical@2.0.1`
- `is-decimal@2.0.1`
- `is-docker@2.2.1`
- `is-fullwidth-code-point@3.0.0`
- `is-hexadecimal@2.0.1`
- `is-plain-obj@4.1.0`
- `is-promise@4.0.0`
- `is-wsl@2.2.0`
- `isarray@1.0.0`
- `jose@6.2.12`
- `jose@6.2.3`
- `json-schema-to-ts@3.1.1`
- `json-schema-traverse@1.0.0`
- `jsonc-parser@3.3.1`
- `jsonfile@6.2.1`
- `jszip@3.10.2`
- `katex@0.18.11`
- `keygrip@1.1.0`
- `khroma@2.1.0`
- `kleur@3.0.3`
- `kleur@4.1.5`
- `koa-compose@4.1.0`
- `koa@3.2.1`
- `layout-base@1.0.2`
- `layout-base@2.0.1`
- `lie@3.3.0`
- `linkifyjs@4.3.3`
- `lodash-es@4.18.1`
- `longest-streak@3.1.0`
- `markdown-table@3.0.4`
- `marked@16.4.2`
- `marked@18.0.5`
- `marked@18.0.9`
- `math-intrinsics@1.1.0`
- `mdast-util-find-and-replace@3.0.2`
- `mdast-util-from-markdown@2.0.3`
- `mdast-util-gfm-footnote@2.1.0`
- `mdast-util-gfm-strikethrough@2.0.0`
- `mdast-util-gfm-table@2.0.0`
- `mdast-util-gfm-task-list-item@2.0.0`
- `mdast-util-math@3.0.0`
- `mdast-util-mdx-expression@2.0.1`
- `mdast-util-mdx-jsx@3.2.0`
- `mdast-util-mdxjs-esm@2.0.1`
- `mdast-util-newline-to-break@2.0.0`
- `mdast-util-phrasing@4.1.0`
- `mdast-util-to-hast@13.2.1`
- `mdast-util-to-markdown-cjk-friendly-gfm-strikethrough@1.0.0`
- `mdast-util-to-markdown-cjk-friendly@1.0.0`
- `mdast-util-to-markdown@2.1.2`
- `mdast-util-to-string@4.0.0`
- `media-typer@1.1.0`
- `media-typer@1.1.1`
- `merge-descriptors@2.0.0`
- `mermaid@11.17.2`
- `micromark-core-commonmark@2.0.3`
- `micromark-extension-cjk-friendly-gfm-strikethrough@2.0.1`
- `micromark-extension-cjk-friendly-util@3.0.1`
- `micromark-extension-cjk-friendly@2.0.2`
- `micromark-extension-gfm-footnote@2.1.0`
- `micromark-extension-gfm-strikethrough@2.1.0`
- `micromark-extension-gfm-table@2.1.1`
- `micromark-extension-gfm-task-list-item@2.1.0`
- `micromark-extension-math@3.1.0`
- `micromark-factory-destination@2.0.1`
- `micromark-factory-label@2.0.1`
- `micromark-factory-space@2.0.1`
- `micromark-factory-title@2.0.1`
- `micromark-factory-whitespace@2.0.1`
- `micromark-util-character@2.1.1`
- `micromark-util-chunked@2.0.1`
- `micromark-util-classify-character@2.0.1`
- `micromark-util-combine-extensions@2.0.1`
- `micromark-util-decode-numeric-character-reference@2.0.2`
- `micromark-util-decode-string@2.0.1`
- `micromark-util-encode@2.0.1`
- `micromark-util-html-tag-name@2.0.1`
- `micromark-util-normalize-identifier@2.0.1`
- `micromark-util-resolve-all@2.0.1`
- `micromark-util-sanitize-uri@2.0.1`
- `micromark-util-subtokenize@2.1.0`
- `micromark-util-symbol@2.0.1`
- `micromark-util-types@2.0.2`
- `micromark@4.0.2`
- `mime-db@1.52.0`
- `mime-db@1.54.0`
- `mime-types@2.1.35`
- `mime-types@3.0.2`
- `minizlib@3.1.0`
- `ms@2.1.3`
- `mustache@4.2.0`
- `nanoid@5.1.16`
- `native-run@2.0.3`
- `negotiator@0.6.3`
- `negotiator@1.0.0`
- `object-assign@4.1.1`
- `object-inspect@1.13.4`
- `oidc-provider@9.12.2`
- `on-finished@2.4.1`
- `oniguruma-parser@0.12.2`
- `oniguruma-to-es@4.3.6`
- `open@8.4.2`
- `orderedmap@2.1.1`
- `package-manager-detector@1.6.0`
- `parse-entities@4.0.2`
- `parse5@7.3.0`
- `parseurl@1.3.3`
- `path-data-parser@0.1.0`
- `path-key@3.1.1`
- `path-to-regexp@8.4.2`
- `pend@1.2.0`
- `pg-cloudflare@1.4.0`
- `pg-connection-string@2.14.0`
- `pg-pool@3.14.0`
- `pg-protocol@1.16.0`
- `pg-types@2.2.0`
- `pg@8.23.0`
- `pgpass@1.0.5`
- `pinyin-pro@3.29.5`
- `pkce-challenge@5.0.1`
- `plist@3.1.1`
- `points-on-curve@0.2.0`
- `points-on-path@0.2.1`
- `postgres-array@2.0.0`
- `postgres-bytea@1.0.1`
- `postgres-date@1.0.7`
- `postgres-interval@1.2.0`
- `process-nextick-args@2.0.1`
- `prompts@2.4.2`
- `property-information@7.2.0`
- `prosemirror-changeset@2.4.6`
- `prosemirror-commands@1.7.2`
- `prosemirror-dropcursor@1.8.4`
- `prosemirror-gapcursor@1.4.1`
- `prosemirror-history@1.5.1`
- `prosemirror-inputrules@1.5.1`
- `prosemirror-keymap@1.2.3`
- `prosemirror-model@1.25.12`
- `prosemirror-schema-list@1.6.0`
- `prosemirror-state@1.4.4`
- `prosemirror-tables@1.8.5`
- `prosemirror-transform@1.12.5`
- `prosemirror-view@1.42.9`
- `proxy-addr@2.0.8`
- `range-parser@1.2.1`
- `range-parser@1.3.0`
- `raw-body@3.0.2`
- `react-compiler-runtime@1.0.0`
- `react-day-picker@10.0.1`
- `react-dom@19.2.7`
- `react-markdown@10.1.0`
- `react-remove-scroll-bar@2.3.8`
- `react-remove-scroll@2.7.2`
- `react-router@8.5.3`
- `react-style-singleton@2.2.3`
- `react-virtuoso@4.18.7`
- `react-zoom-pan-pinch@4.0.3`
- `react@19.2.7`
- `readable-stream@2.3.8`
- `readable-stream@3.6.2`
- `regex-recursion@6.0.2`
- `regex-utilities@2.3.0`
- `regex@6.1.0`
- `rehype-katex@7.0.1`
- `rehype-raw@7.0.0`
- `rehype-sanitize@6.0.0`
- `remark-breaks@4.0.0`
- `remark-cjk-friendly-gfm-strikethrough@2.3.1`
- `remark-cjk-friendly@2.3.2`
- `remark-math@6.0.0`
- `remark-parse@11.0.0`
- `remark-rehype@11.1.2`
- `require-from-string@2.0.2`
- `rope-sequence@1.3.4`
- `roughjs@4.6.6`
- `router@2.2.0`
- `safe-buffer@5.1.2`
- `safe-buffer@5.2.1`
- `safer-buffer@2.1.2`
- `scheduler@0.27.0`
- `send@1.2.1`
- `serve-static@2.2.1`
- `setimmediate@1.0.5`
- `shebang-command@2.0.0`
- `shebang-regex@3.0.0`
- `shiki@4.2.0`
- `side-channel-list@1.0.1`
- `side-channel-map@1.0.1`
- `side-channel-weakmap@1.0.2`
- `side-channel@1.1.1`
- `simple-plist@1.3.1`
- `sisteransi@1.0.5`
- `slice-ansi@4.0.0`
- `sonner@2.0.7`
- `space-separated-tokens@2.0.2`
- `standardwebhooks@1.0.0`
- `statuses@1.5.0`
- `statuses@2.0.2`
- `streamsearch@1.1.0`
- `strictdom@1.0.1`
- `string-width@4.2.3`
- `string_decoder@1.1.1`
- `string_decoder@1.3.0`
- `stringify-entities@4.0.4`
- `strip-ansi@6.0.1`
- `strtok3@10.3.5`
- `style-to-js@1.1.21`
- `style-to-object@1.0.14`
- `stylis@4.4.0`
- `tailwind-merge@3.6.0`
- `through2@4.0.2`
- `tinyexec@1.2.4`
- `toidentifier@1.0.1`
- `token-types@6.1.2`
- `tree-kill@1.2.2`
- `trim-lines@3.0.1`
- `trough@2.2.0`
- `ts-algebra@2.0.0`
- `ts-dedent@2.2.0`
- `tsscmp@1.0.6`
- `type-is@2.1.0`
- `uint8array-extras@1.6.0`
- `undici-types@6.21.0`
- `undici-types@7.18.2`
- `unified@11.0.5`
- `unist-util-find-after@5.0.0`
- `unist-util-is@6.0.1`
- `unist-util-position@5.0.0`
- `unist-util-remove-position@5.0.0`
- `unist-util-stringify-position@4.0.0`
- `unist-util-visit-parents@6.0.2`
- `unist-util-visit@5.1.0`
- `universalify@2.0.1`
- `unpipe@1.0.0`
- `untildify@4.0.0`
- `use-callback-ref@1.3.3`
- `use-sidecar@1.1.3`
- `use-sync-external-store@1.6.0`
- `util-deprecate@1.0.2`
- `uuid@14.0.0`
- `uuid@14.0.1`
- `vary@1.1.2`
- `vaul@1.1.2`
- `vfile-location@5.0.3`
- `vfile-message@4.0.3`
- `vfile@6.0.3`
- `w3c-keyname@2.2.8`
- `web-namespaces@2.0.1`
- `wrap-ansi@7.0.0`
- `ws@8.23.1`
- `xml2js@0.6.2`
- `xmlbuilder@11.0.1`
- `xmlbuilder@15.1.1`
- `xtend@4.0.2`
- `yauzl@2.10.0`
- `zod@4.6.7`
- `zustand@5.0.14`
- `zwitch@2.0.4`

### ISC（51）

- `@capacitor/synapse@1.0.4`
- `@isaacs/fs-minipass@4.0.1`
- `@ungap/structured-clone@1.3.1`
- `at-least-node@1.0.0`
- `d3-axis@3.0.0`
- `d3-brush@3.0.0`
- `d3-chord@3.0.1`
- `d3-color@3.1.0`
- `d3-contour@4.0.2`
- `d3-delaunay@6.0.4`
- `d3-dispatch@3.0.1`
- `d3-drag@3.0.0`
- `d3-dsv@3.0.1`
- `d3-fetch@3.0.1`
- `d3-force@3.0.0`
- `d3-format@3.1.2`
- `d3-geo@3.1.1`
- `d3-hierarchy@3.1.2`
- `d3-interpolate@3.0.1`
- `d3-polygon@3.0.1`
- `d3-quadtree@3.0.1`
- `d3-random@3.0.1`
- `d3-scale-chromatic@3.1.0`
- `d3-scale@4.0.2`
- `d3-selection@3.0.0`
- `d3-time-format@4.1.0`
- `d3-time@3.1.0`
- `d3-timer@3.0.1`
- `d3-transition@3.0.1`
- `d3-zoom@3.0.0`
- `d3@7.9.0`
- `delaunator@5.1.0`
- `graceful-fs@4.2.11`
- `hast-util-from-dom@5.0.1`
- `inherits@2.0.4`
- `ini@4.1.3`
- `internmap@1.0.1`
- `internmap@2.0.3`
- `isexe@2.0.0`
- `lucide-react@0.511.0`
- `once@1.4.0`
- `pg-int8@1.0.1`
- `sax@1.1.4`
- `semver@7.8.2`
- `setprototypeof@1.2.0`
- `signal-exit@3.0.7`
- `split2@4.2.0`
- `which@2.0.2`
- `wrappy@1.0.2`
- `yaml@2.9.1`
- `zod-to-json-schema@3.25.2`

### Apache-2.0（25）

- `@agentclientprotocol/sdk@1.4.0`
- `@agentclientprotocol/sdk@1.9.0`
- `@chevrotain/types@11.1.2`
- `@e965/xlsx@0.20.3`
- `@qwen-code/sdk@0.1.8`
- `@videojs/core@10.0.1`
- `@videojs/media@10.0.1`
- `@videojs/native-hls-video@10.0.1`
- `@videojs/react@10.0.1`
- `@videojs/spf@10.0.1`
- `@videojs/store@10.0.1`
- `@videojs/utils@10.0.1`
- `beecodeai-daemon@0.1.0`
- `beecodeai-server@0.1.0`
- `beecodeai-web@0.1.0`
- `class-variance-authority@0.7.1`
- `docx-preview@0.4.1`
- `drizzle-orm@0.45.2`
- `elementtree@0.1.7`
- `openai@6.49.0`
- `pdfjs-dist@4.10.38`
- `signal-polyfill@0.2.2`
- `typescript@6.0.3`
- `uuidv7@1.2.1`
- `xcode@4.0.0`

### BlueOak-1.0.0（12）

- `@isaacs/nonrecursive-glob-match@1.1.0`
- `chownr@3.0.0`
- `glob@14.0.4`
- `lru-cache@11.5.1`
- `lru-cache@11.5.3`
- `minimatch@11.0.10`
- `minipass@7.1.3`
- `package-json-from-dist@1.0.1`
- `path-scurry@3.0.0`
- `rimraf@6.1.4`
- `tar@7.5.22`
- `yallist@5.0.0`

### BSD-3-Clause（14）

- `d3-array@2.12.1`
- `d3-array@3.2.4`
- `d3-ease@3.0.1`
- `d3-path@1.0.9`
- `d3-path@3.1.0`
- `d3-sankey@0.12.3`
- `d3-shape@1.3.7`
- `d3-shape@3.2.0`
- `diff@9.0.0`
- `fast-uri@3.1.9`
- `ieee754@1.2.1`
- `qs@6.17.1`
- `rrule@2.8.1`
- `rw@1.3.3`

### MPL-2.0（3）

- `@capgo/capacitor-device-info@8.0.14`
- `@capgo/capacitor-pdf-generator@8.0.43`
- `dompurify@3.4.17`

### Unlicense（4）

- `big-integer@1.6.52`
- `fast-sha256@1.3.0`
- `robust-predicates@3.0.3`
- `stream-buffers@2.2.0`

### BSD-2-Clause（2）

- `entities@6.0.1`
- `json-schema-typed@8.0.2`

### Custom: LICENSE.md（2）

- `@anthropic-ai/claude-agent-sdk-linux-x64-musl@0.3.241`
- `@anthropic-ai/claude-agent-sdk-linux-x64@0.3.241`

### 0BSD（1）

- `tslib@2.8.1`

### Custom: README.md（1）

- `@anthropic-ai/claude-agent-sdk@0.3.241`

### MIT AND Zlib（1）

- `pako@1.0.11`

### Apache-2.0 OR MIT（1）

- `@tauri-apps/api@2.12.4`

## Rust 依赖（cargo，506 个）

### MIT（344）

- `android_system_properties@0.1.6`
- `anyhow@1.0.104`
- `async-broadcast@0.7.2`
- `async-recursion@1.1.1`
- `async-trait@0.1.92`
- `atk-sys@0.18.2`
- `atk@0.18.2`
- `base64@0.21.7`
- `base64@0.22.1`
- `bitflags@2.13.1`
- `block-buffer@0.10.4`
- `block2@0.6.2`
- `bumpalo@3.20.3`
- `bytes@1.12.1`
- `cairo-rs@0.18.5`
- `cairo-sys-rs@0.18.2`
- `camino@1.2.5`
- `cargo_metadata@0.19.2`
- `cargo-platform@0.1.9`
- `cc@1.4.3`
- `cfb@0.7.3`
- `cfg-expr@0.15.8`
- `cfg-if@1.0.4`
- `chrono@0.4.45`
- `combine@4.6.7`
- `cookie@0.18.2`
- `core-foundation-sys@0.8.7`
- `core-foundation@0.10.1`
- `core-graphics-types@0.2.0`
- `core-graphics@0.25.0`
- `cpufeatures@0.2.17`
- `crc32fast@1.5.0`
- `crossbeam-channel@0.5.16`
- `crossbeam-utils@0.8.22`
- `crypto-common@0.1.7`
- `darling_core@0.23.0`
- `darling_macro@0.23.0`
- `darling@0.23.0`
- `defmt-macros@1.1.1`
- `defmt-parser@1.0.0`
- `defmt@1.1.1`
- `deranged@0.5.8`
- `derive_more-impl@2.1.1`
- `derive_more@2.1.1`
- `digest@0.10.7`
- `dirs-sys@0.5.0`
- `dirs@6.0.0`
- `displaydoc@0.2.7`
- `dlopen2_derive@0.4.3`
- `dlopen2@0.8.2`
- `dom_query@0.27.0`
- `dtoa@1.0.11`
- `dyn-clone@1.0.20`
- `embed_plist@1.2.2`
- `embed-resource@3.0.11`
- `endi@1.1.1`
- `enumflags2_derive@0.7.12`
- `enumflags2@0.7.12`
- `erased-serde@0.4.10`
- `errno@0.3.14`
- `fdeflate@0.3.7`
- `field-offset@0.3.6`
- `find-msvc-tools@0.1.11`
- `flate2@1.1.9`
- `form_urlencoded@1.2.2`
- `futures-channel@0.3.34`
- `futures-core@0.3.34`
- `futures-executor@0.3.34`
- `futures-io@0.3.34`
- `futures-macro@0.3.34`
- `futures-sink@0.3.34`
- `futures-task@0.3.34`
- `futures-util@0.3.34`
- `gdk-pixbuf-sys@0.18.0`
- `gdk-pixbuf@0.18.5`
- `gdk-sys@0.18.2`
- `gdk@0.18.2`
- `gdkwayland-sys@0.18.2`
- `gdkx11-sys@0.18.2`
- `gdkx11@0.18.2`
- `generic-array@0.14.7`
- `getrandom@0.2.17`
- `getrandom@0.3.4`
- `getrandom@0.4.3`
- `gio-sys@0.18.1`
- `gio@0.18.4`
- `glib-macros@0.18.5`
- `glib-sys@0.18.1`
- `glib@0.18.5`
- `glob@0.3.4`
- `gobject-sys@0.18.0`
- `gtk-sys@0.18.2`
- `gtk@0.18.2`
- `gtk3-macros@0.18.2`
- `hashbrown@0.12.3`
- `hashbrown@0.17.1`
- `heck@0.4.1`
- `heck@0.5.0`
- `hermit-abi@0.5.2`
- `hex@0.4.3`
- `html5ever@0.38.0`
- `http-body-util@0.1.5`
- `http-body@1.1.0`
- `http@1.5.0`
- `httparse@1.10.1`
- `hyper-util@0.1.20`
- `hyper@1.11.0`
- `iana-time-zone-haiku@0.1.2`
- `iana-time-zone@0.1.65`
- `ico@0.5.0`
- `idna@1.1.0`
- `infer@0.19.0`
- `ipnet@2.12.1`
- `is-docker@0.2.0`
- `is-wsl@0.4.0`
- `itoa@1.0.18`
- `javascriptcore-rs-sys@1.1.1`
- `javascriptcore-rs@1.1.2`
- `jni-sys-macros@0.4.1`
- `jni-sys@0.3.1`
- `jni-sys@0.4.1`
- `js-sys@0.3.104`
- `jsonptr@0.6.3`
- `keyboard-types@0.7.0`
- `libc@0.2.189`
- `libredox@0.1.20`
- `lock_api@0.4.14`
- `log@0.4.33`
- `markup5ever@0.38.0`
- `memoffset@0.9.1`
- `mime@0.3.17`
- `miniz_oxide@0.8.9`
- `mio@1.2.2`
- `ndk-sys@0.6.0+11769913`
- `ndk@0.9.0`
- `new_debug_unreachable@1.0.6`
- `num-conv@0.2.2`
- `num-traits@0.2.19`
- `objc2-encode@4.1.0`
- `objc2-foundation@0.3.2`
- `objc2@0.6.4`
- `once_cell@1.21.4`
- `open@5.4.4`
- `ordered-stream@0.2.0`
- `pango-sys@0.18.0`
- `pango@0.18.3`
- `parking_lot_core@0.9.12`
- `parking_lot@0.12.5`
- `percent-encoding@2.3.2`
- `phf_codegen@0.13.1`
- `phf_generator@0.13.1`
- `phf_macros@0.13.1`
- `phf_shared@0.13.1`
- `phf@0.13.1`
- `piper@0.2.5`
- `pkg-config@0.3.34`
- `plist@1.10.0`
- `png@0.17.16`
- `png@0.18.1`
- `powerfmt@0.2.0`
- `precomputed-hash@0.1.1`
- `proc-macro-crate@1.3.1`
- `proc-macro-crate@2.0.2`
- `proc-macro-crate@3.5.0`
- `proc-macro-error-attr@1.0.4`
- `proc-macro-error@1.0.4`
- `proc-macro2@1.0.107`
- `quick-xml@0.41.0`
- `quote@1.0.47`
- `r-efi@5.3.0`
- `r-efi@6.0.0`
- `raw-window-handle@0.6.2`
- `redox_syscall@0.5.18`
- `redox_users@0.5.2`
- `ref-cast-impl@1.0.27`
- `ref-cast@1.0.27`
- `regex-automata@0.4.18`
- `regex-syntax@0.8.11`
- `regex@1.13.1`
- `reqwest@0.13.4`
- `rfd@0.16.0`
- `rustc_version@0.4.1`
- `rustls-pki-types@1.15.1`
- `rustversion@1.0.23`
- `schemars_derive@0.8.22`
- `schemars@0.8.22`
- `schemars@0.9.0`
- `schemars@1.2.2`
- `scopeguard@1.2.0`
- `semver@1.0.28`
- `serde_core@1.0.229`
- `serde_derive_internals@0.29.1`
- `serde_derive@1.0.229`
- `serde_json@1.0.151`
- `serde_repr@0.1.21`
- `serde_spanned@0.6.9`
- `serde_spanned@1.1.1`
- `serde_with_macros@3.22.0`
- `serde_with@3.22.0`
- `serde-untagged@0.1.9`
- `serde@1.0.229`
- `serialize-to-javascript-impl@0.1.2`
- `serialize-to-javascript@0.1.2`
- `servo_arc@0.4.3`
- `sha2@0.10.9`
- `shlex@2.0.1`
- `signal-hook-registry@1.4.8`
- `simd-adler32@0.3.10`
- `slab@0.4.12`
- `smallvec@1.15.2`
- `socket2@0.6.5`
- `softbuffer@0.4.8`
- `soup3-sys@0.5.0`
- `soup3@0.5.0`
- `stable_deref_trait@1.2.1`
- `string_cache_codegen@0.6.1`
- `string_cache@0.9.0`
- `strsim@0.11.1`
- `swift-rs@1.0.7`
- `syn@1.0.109`
- `syn@2.0.119`
- `syn@3.0.3`
- `syn@3.0.5`
- `synstructure@0.13.2`
- `system-deps@6.2.2`
- `tao-macros@0.1.4`
- `tauri-winres@0.3.6`
- `tempfile@3.27.0`
- `tendril@0.5.1`
- `thiserror-impl@1.0.69`
- `thiserror-impl@2.0.20`
- `thiserror@1.0.69`
- `thiserror@2.0.20`
- `time-core@0.1.9`
- `time-macros@0.2.32`
- `time@0.3.55`
- `tinyvec_macros@0.1.1`
- `tokio-util@0.7.19`
- `tokio@1.53.1`
- `toml_datetime@0.6.3`
- `toml_datetime@0.7.5+spec-1.1.0`
- `toml_datetime@1.1.1+spec-1.1.0`
- `toml_edit@0.19.15`
- `toml_edit@0.20.2`
- `toml_edit@0.25.13+spec-1.1.0`
- `toml_parser@1.1.3+spec-1.1.0`
- `toml_writer@1.1.2+spec-1.1.0`
- `toml@0.8.2`
- `toml@0.9.12+spec-1.1.0`
- `toml@1.1.4+spec-1.1.0`
- `tower-http@0.6.11`
- `tower-layer@0.3.3`
- `tower-service@0.3.3`
- `tower@0.5.3`
- `tracing-attributes@0.1.31`
- `tracing-core@0.1.36`
- `tracing@0.1.44`
- `tray-icon@0.24.2`
- `try-lock@0.2.5`
- `typeid@1.0.3`
- `typenum@1.20.1`
- `uds_windows@1.2.1`
- `unicode-segmentation@1.13.3`
- `ureq@2.12.1`
- `url@2.5.8`
- `urlpattern@0.3.0`
- `version-compare@0.2.1`
- `vswhom-sys@0.1.3`
- `vswhom@0.1.0`
- `want@0.3.1`
- `wasm-bindgen-futures@0.4.77`
- `wasm-bindgen-macro-support@0.2.127`
- `wasm-bindgen-macro@0.2.127`
- `wasm-bindgen-shared@0.2.127`
- `wasm-bindgen@0.2.127`
- `wasm-streams@0.5.0`
- `web_atoms@0.2.6`
- `web-sys@0.3.104`
- `webkit2gtk-sys@2.0.2`
- `webkit2gtk@2.0.2`
- `webview2-com-macros@0.8.1`
- `webview2-com-sys@0.38.2`
- `webview2-com@0.38.2`
- `windows_aarch64_gnullvm@0.42.2`
- `windows_aarch64_gnullvm@0.52.6`
- `windows_aarch64_gnullvm@0.53.1`
- `windows_aarch64_msvc@0.42.2`
- `windows_aarch64_msvc@0.52.6`
- `windows_aarch64_msvc@0.53.1`
- `windows_i686_gnu@0.42.2`
- `windows_i686_gnu@0.52.6`
- `windows_i686_gnu@0.53.1`
- `windows_i686_gnullvm@0.52.6`
- `windows_i686_gnullvm@0.53.1`
- `windows_i686_msvc@0.42.2`
- `windows_i686_msvc@0.52.6`
- `windows_i686_msvc@0.53.1`
- `windows_x86_64_gnu@0.42.2`
- `windows_x86_64_gnu@0.52.6`
- `windows_x86_64_gnu@0.53.1`
- `windows_x86_64_gnullvm@0.42.2`
- `windows_x86_64_gnullvm@0.52.6`
- `windows_x86_64_gnullvm@0.53.1`
- `windows_x86_64_msvc@0.42.2`
- `windows_x86_64_msvc@0.52.6`
- `windows_x86_64_msvc@0.53.1`
- `windows-collections@0.2.0`
- `windows-core@0.61.2`
- `windows-core@0.62.2`
- `windows-future@0.2.1`
- `windows-implement@0.60.2`
- `windows-interface@0.59.3`
- `windows-link@0.1.3`
- `windows-link@0.2.1`
- `windows-numerics@0.2.0`
- `windows-result@0.3.4`
- `windows-result@0.4.1`
- `windows-strings@0.4.2`
- `windows-strings@0.5.1`
- `windows-sys@0.45.0`
- `windows-sys@0.52.0`
- `windows-sys@0.59.0`
- `windows-sys@0.60.2`
- `windows-sys@0.61.2`
- `windows-targets@0.42.2`
- `windows-targets@0.52.6`
- `windows-targets@0.53.5`
- `windows-threading@0.1.0`
- `windows-version@0.1.7`
- `windows@0.61.3`
- `winnow@0.5.40`
- `winnow@0.7.15`
- `winnow@1.0.4`
- `winreg@0.55.0`
- `x11-dl@2.21.0`
- `x11@2.21.0`
- `zbus_macros@5.19.0`
- `zbus_names@4.3.4`
- `zbus@5.19.0`
- `zcheapstr@1.1.0`
- `zmij@1.0.23`
- `zvariant_derive@5.15.0`
- `zvariant_utils@4.2.0`
- `zvariant@5.15.0`

### Apache-2.0（52）

- `async-channel@2.5.0`
- `async-executor@1.14.0`
- `async-io@2.6.0`
- `async-lock@3.4.2`
- `async-process@2.5.0`
- `async-signal@0.2.14`
- `async-task@4.7.1`
- `atomic-waker@1.1.2`
- `autocfg@1.5.1`
- `bit-set@0.8.0`
- `bit-vec@0.8.0`
- `blocking@1.6.2`
- `cargo_toml@0.22.3`
- `concurrent-queue@2.5.0`
- `ctor-proc-macro@0.0.7`
- `ctor@0.8.0`
- `dtor-proc-macro@0.0.6`
- `dtor@0.3.0`
- `equivalent@1.0.2`
- `event-listener-strategy@0.5.4`
- `event-listener@5.4.2`
- `fastrand@2.5.0`
- `futures-lite@2.6.1`
- `idna_adapter@1.2.2`
- `indexmap@1.9.3`
- `indexmap@2.14.0`
- `libappindicator-sys@0.9.0`
- `libappindicator@0.9.0`
- `muda@0.19.3`
- `parking@2.2.1`
- `pin-project-lite@0.2.17`
- `polling@3.11.0`
- `portable-atomic-util@0.2.7`
- `portable-atomic@1.15.0`
- `rustc-hash@2.1.3`
- `rustls@0.23.46`
- `sync_wrapper@1.0.2`
- `tao@0.35.3`
- `tauri-build@2.6.3`
- `tauri-codegen@2.6.3`
- `tauri-macros@2.6.3`
- `tauri-plugin-single-instance@2.4.3`
- `tauri-runtime-wry@2.11.4`
- `tauri-runtime@2.11.3`
- `tauri-utils@2.9.3`
- `tauri@2.11.5`
- `utf8_iter@1.0.4`
- `uuid@1.24.1`
- `velopack@1.3.39-g8d2844f`
- `window-vibrancy@0.6.0`
- `wry@0.55.1`
- `zeroize@1.9.1`

### MIT/Apache-2.0（30）
- `anstream@1.0.0`
- `anstyle-parse@1.0.0`
- `anstyle-query@1.1.5`
- `anstyle-wincon@3.0.11`
- `anstyle@1.0.14`
- `bitflags@1.3.2`
- `bs58@0.5.1`
- `clap@4.6.7`
- `clap_builder@4.6.7`
- `clap_derive@4.6.7`
- `clap_lex@1.1.1`
- `colorchoice@1.0.5`
- `foreign-types-macros@0.2.4`
- `foreign-types-shared@0.3.1`
- `foreign-types@0.5.0`
- `ident_case@1.0.1`
- `is_terminal_polyfill@1.70.2`
- `jni@0.21.1`
- `json-patch@3.0.1`
- `once_cell_polyfill@1.70.2`
- `siphasher@1.0.3`
- `unic-char-property@0.9.0`
- `unic-char-range@0.9.0`
- `unic-common@0.9.0`
- `unic-ucd-ident@0.9.0`
- `unic-ucd-version@0.9.0`
- `version_check@0.9.5`
- `winapi-i686-pc-windows-gnu@0.4.0`
- `winapi-x86_64-pc-windows-gnu@0.4.0`
- `winapi@0.3.9`

### Unicode-3.0（18）

- `icu_collections@2.3.0`
- `icu_locale_core@2.3.0`
- `icu_normalizer_data@2.3.0`
- `icu_normalizer@2.3.0`
- `icu_properties_data@2.3.0`
- `icu_properties@2.3.0`
- `icu_provider@2.3.0`
- `litemap@0.8.3`
- `potential_utf@0.1.6`
- `tinystr@0.8.4`
- `writeable@0.6.4`
- `yoke-derive@0.8.2`
- `yoke@0.8.3`
- `zerofrom-derive@0.1.7`
- `zerofrom@0.1.8`
- `zerotrie@0.2.5`
- `zerovec-derive@0.11.5`
- `zerovec@0.11.7`

### Zlib（18）

- `bytemuck@1.25.2`
- `dispatch2@0.3.1`
- `foldhash@0.2.0`
- `objc2-app-kit@0.3.2`
- `objc2-cloud-kit@0.3.2`
- `objc2-core-data@0.3.2`
- `objc2-core-foundation@0.3.2`
- `objc2-core-graphics@0.3.2`
- `objc2-core-image@0.3.2`
- `objc2-core-location@0.3.2`
- `objc2-core-text@0.3.2`
- `objc2-exception-helper@0.1.1`
- `objc2-io-surface@0.3.2`
- `objc2-quartz-core@0.3.2`
- `objc2-ui-kit@0.3.2`
- `objc2-user-notifications@0.3.2`
- `objc2-web-kit@0.3.2`
- `tinyvec@1.12.0`

### Unlicense（9）

- `aho-corasick@1.1.5`
- `byteorder@1.5.0`
- `jiff-core@0.1.0`
- `jiff-static@0.2.35`
- `jiff-tzdb-platform@0.1.3`
- `jiff-tzdb@0.1.8`
- `jiff@0.2.35`
- `memchr@2.8.3`
- `winapi-util@0.1.11`

### Apache-2.0 WITH LLVM-exception（6）

- `linux-raw-sys@0.12.1`
- `rustix@1.1.4`
- `target-lexicon@0.12.16`
- `wasi@0.11.1+wasi-snapshot-preview1`
- `wasip2@1.0.4+wasi-0.2.12`
- `wit-bindgen@0.57.1`

### BSD-3-Clause（5）

- `alloc-no-stdlib@2.0.4`
- `alloc-stdlib@0.2.4`
- `num_enum_derive@0.7.6`
- `num_enum@0.7.6`
- `subtle@2.6.1`

### MPL-2.0（5）

- `cssparser-macros@0.6.1`
- `cssparser@0.36.0`
- `dtoa-short@0.3.5`
- `option-ext@0.2.0`
- `selectors@0.36.1`

### Apache-2.0/MIT（4）
- `cesu8@1.1.0`
- `dbus@0.9.12`
- `libdbus-sys@0.2.7`
- `utf8parse@0.2.2`

### ISC（3）

- `libloading@0.7.4`
- `rustls-webpki@0.103.15`
- `untrusted@0.9.0`

### CDLA-Permissive-2.0（2）

- `webpki-roots@0.26.11`
- `webpki-roots@1.0.9`

### Unlicense/MIT（2）

- `same-file@1.0.6`
- `walkdir@2.5.0`

### (MIT（1）

- `unicode-ident@1.0.24`

### 0BSD（1）

- `adler2@2.0.1`

### Apache-2.0 / MIT（1）

- `fnv@1.0.7`

### Apache-2.0 AND ISC（1）

- `ring@0.17.14`

### Apache-2.0 AND MIT（1）

- `dpi@0.1.2`

### BSD-3-Clause AND MIT（1）

- `brotli@8.0.4`

### BSD-3-Clause/MIT（1）

- `brotli-decompressor@5.0.3`

### CC0-1.0（1）

- `dunce@1.0.5`

## 专有组件

以下组件不是开源许可，随发行包一起分发，使用须遵守各自条款：

- Anthropic 的 Claude Agent SDK 及其平台二进制（npm 包 `@anthropic-ai/claude-agent-sdk*`）：© Anthropic PBC，All rights reserved。daemon 发行二进制会打包，本仓库不修改其二进制、由用户自带 API Key。条款见 <https://code.claude.com/docs/en/legal-and-compliance>。

## 第三方二进制（tea）

Gitea CLI `tea` 不随 Server 制品分发。daemon 在本机 PATH 缺失时从 Gitea 官方 `https://dl.gitea.com/tea/` 读取最新版本并下载到产品 bin 目录；安全模型是信任 HTTPS + 官方源，不做本地 sha256 绑定。本仓库不修改其二进制。Android 手机服务端版仍随包分发 Termux 构建的 `tea`（官方静态制品在 Android 上无法被 daemon 直接执行，见 deploy/android-runtime/README.md）。

- Gitea CLI `tea`（各平台二进制）：MIT License，© Gitea Authors。源码与许可：<https://gitea.com/gitea/tea>。

Android 主机版运行时安装器使用 `com.github.luben:zstd-jni:1.5.7-12`（BSD-2-Clause），内含 Zstandard 1.5.7（BSD-3-Clause）。完整许可见 [zstd-jni-licenses](deploy/android-runtime/zstd-jni-licenses)，随主机版运行时分发至 `usr/share/licenses/zstd-jni/`。

运行时归档（`runtime.tar.zst`）的 tar 条目由 `org.apache.commons:commons-compress:1.27.1`（Apache-2.0）解析；它传递依赖 `commons-io:2.16.1`、`commons-codec:1.17.1`、`commons-lang3:3.16.0`（均为 Apache-2.0）。完整许可见 [commons-compress-licenses](deploy/android-runtime/commons-compress-licenses)，随主机版运行时分发至 `usr/share/licenses/commons-compress/`。

## 随包分发的 Android 手机服务端运行时（Termux aarch64 包）

手机服务端版 APK 内置下列 Termux aarch64 运行时包（未修改二进制；仅按 App 私有目录重写 RUNPATH）。
其中 termux-exec 由本仓库打了补丁（单一 exec 入口新增外部 Linux 程序分流，补丁见 deploy/android-runtime/native/termux-exec-bee.patch），补丁部分同样以 Apache-2.0 提供。

手机服务端版 APK 另内置 Termux 官方 bootstrap（`packages.lock.json` 的 `termuxBootstrap`，
2026.11.29-r1+apt.android-7），首次启动解包成用户 Termux 前缀。bootstrap 内的包与上表同源
（Termux 官方 aarch64 仓库），未修改二进制；许可文本随包位于用户前缀
`usr/share/doc/<包>/copyright` 与 `usr/share/licenses/`，其中 proot、termux-exec 等与上表相同组件
按上表口径处理。
各包的许可证以上游项目为准，分发前必须随包附上完整许可证文本，并为 GPL 组件提供对应源码或书面要约。
升级运行时包时同步更新本清单。

| 包 | 版本 | 上游 |
| --- | --- | --- |
| `abseil-cpp` | 20260817.0 | https://abseil.io |
| `android-tools`（仅 `bin/adb`） | 37.0.0p1-3 | https://developer.android.com/tools/adb |
| `attr` | 2.6.0 | http://savannah.nongnu.org/projects/attr/ |
| `bash` | 5.3.20 | https://www.gnu.org/software/bash/ |
| `bc` | 1.08.2-1 | https://www.gnu.org/software/bc/ |
| `brotli` | 1.2.1 | https://github.com/google/brotli |
| `bun` | 1.4.5 | https://bun.com |
| `bzip2` | 1.0.8-8 | http://www.bzip.org/ |
| `c-ares` | 1.34.9 | https://c-ares.org/ |
| `ca-certificates` | 1:2026.10.20-1 | https://curl.se/docs/caextract.html |
| `cmocka` | 2.0.2 | https://cmocka.org/ |
| `coreutils` | 9.12 | https://www.gnu.org/software/coreutils/ |
| `curl` | 8.23.0 | https://curl.se/ |
| `dash` | 0.5.13.5 | http://gondor.apana.org.au/~herbert/dash/ |
| `dialog` | 1.3-20260721-0 | https://invisible-island.net/dialog/ |
| `diffutils` | 3.12-2 | https://www.gnu.org/software/diffutils/ |
| `dnsutils` | 9.20.30 | https://www.isc.org/bind/ |
| `file` | 5.48-3 | https://darwinsys.com/file/ |
| `findutils` | 4.11.0 | https://www.gnu.org/software/findutils/ |
| `flex` | 2.6.4-5 | https://github.com/westes/flex |
| `fmt` | 1:12.2.0 | https://fmt.dev |
| `freetype` | 2.15.0 | https://www.freetype.org |
| `fribidi` | 1.0.18 | https://github.com/fribidi/fribidi/ |
| `gawk` | 5.4.1 | https://www.gnu.org/software/gawk/ |
| `gdbm` | 1.26-1 | https://www.gnu.org.ua/software/gdbm/ |
| `gh` | 2.103.3 | https://cli.github.com/ |
| `giflib` | 6.1.3 | https://giflib.sourceforge.net/ |
| `git` | 2.56.0 | https://git-scm.com/ |
| `glib` | 2.90.1 | https://developer.gnome.org/glib/ |
| `grep` | 3.12-3 | https://www.gnu.org/software/grep/ |
| `gzip` | 1.15 | https://www.gnu.org/software/gzip/ |
| `harfbuzz` | 15.2.0 | https://www.freedesktop.org/wiki/Software/HarfBuzz/ |
| `jq` | 1.8.2 | https://jqlang.org/ |
| `json-c` | 0.19 | https://github.com/json-c/json-c/wiki |
| `krb5` | 1.22.2 | https://web.mit.edu/kerberos |
| `ldns` | 1.9.2 | https://www.nlnetlabs.nl/projects/ldns/ |
| `less` | 710 | https://www.greenwoodsoftware.com/less/ |
| `libacl` | 2.4.0 | http://savannah.nongnu.org/projects/acl |
| `libandroid-execinfo` | 0.1-3 | https://man7.org/linux/man-pages/man3/backtrace.3.html |
| `libandroid-glob` | 0.6-3 | https://man7.org/linux/man-pages/man3/glob.3.html |
| `libandroid-posix-semaphore` | 0.1-4 | https://man7.org/linux/man-pages/man7/sem_overview.7.html |
| `libandroid-selinux` | 14.0.0.11-1 | https://selinuxproject.org |
| `libandroid-shmem` | 0.7 | https://github.com/termux/libandroid-shmem |
| `libandroid-spawn` | 0.3 | https://man7.org/linux/man-pages/man3/posix_spawn.3.html |
| `libandroid-support` | 29-1 | https://github.com/termux/libandroid-support |
| `libbsd` | 0.12.2 | https://libbsd.freedesktop.org |
| `libbz2` | 1.0.8-8 | http://www.bzip.org/ |
| `libc++` | 30 | https://libcxx.llvm.org/ |
| `libcap` | 2.78 | https://sites.google.com/site/fullycapable/ |
| `libcap-ng` | 2:0.9.6 | https://people.redhat.com/sgrubb/libcap-ng/ |
| `libcrypt` | 0.2-6 | http://michael.dipperstein.com/crypt/ |
| `libcurl` | 8.23.0 | https://curl.se/ |
| `libdb` | 18.1.40-6 | https://www.oracle.com/database/berkeley-db |
| `libedit` | 20260512-3.1-0 | https://thrysoee.dk/editline/ |
| `libexpat` | 2.9.0 | https://libexpat.github.io/ |
| `libffi` | 3.8.2 | https://sourceware.org/libffi/ |
| `libgmp` | 6.3.0-2 | https://gmplib.org/ |
| `libgraphite` | 1.3.15 | https://github.com/silnrsi/graphite |
| `libiconv` | 1.19 | https://www.gnu.org/software/libiconv/ |
| `libicu` | 79.1 | http://site.icu-project.org/home |
| `libimagequant` | 4.4.1 | https://pngquant.org/lib/ |
| `libjpeg-turbo` | 3.2.1 | https://libjpeg-turbo.virtualgl.org |
| `liblz4` | 1.10.0-1 | https://github.com/lz4/lz4 |
| `liblzma` | 5.8.4 | https://tukaani.org/xz/ |
| `liblzo` | 2.10-5 | http://www.oberhumer.com/opensource/lzo |
| `libmagic` | 5.48-3 | https://darwinsys.com/file/ |
| `libmd` | 1.3.0 | https://www.hadrons.org/software/libmd/ |
| `libmpfr` | 4.2.2 | https://www.mpfr.org/ |
| `libnghttp2` | 1.70.0 | https://nghttp2.org/ |
| `libnghttp3` | 1.18.0 | https://nghttp2.org/nghttp3/ |
| `libngtcp2` | 1.25.0 | https://github.com/ngtcp2/ngtcp2 |
| `libopenblas` | 0.3.34 | https://www.openblas.net |
| `libpng` | 1.6.59 | http://www.libpng.org/pub/png/libpng.html |
| `libpq` | 18.6 | https://www.postgresql.org |
| `libprotobuf` | 2:36.2-1 | https://protobuf.dev |
| `libraqm` | 0.11.0 | https://github.com/HOST-Oman/libraqm |
| `libre2` | 2025-11-05-3 | https://github.com/google/re2 |
| `libresolv-wrapper` | 1.1.8 | https://cwrap.org/resolv_wrapper.html |
| `libsmartcols` | 2.42.4 | https://en.wikipedia.org/wiki/Util-linux |
| `libsqlite` | 3.54.1 | https://www.sqlite.org |
| `libtalloc` | 2.5.0 | https://talloc.samba.org/ |
| `libssh2` | 1.11.1-2 | https://www.libssh2.org |
| `libtiff` | 4.7.2 | http://www.simplesystems.org/libtiff/ |
| `libtirpc` | 1.3.8 | http://git.linux-nfs.org/?p=steved/libtirpc.git |
| `liburcu` | 0.15.7 | https://liburcu.org/ |
| `libuuid` | 2.42.4 | https://en.wikipedia.org/wiki/Util-linux |
| `libuv` | 1.53.0 | https://libuv.org |
| `libwebp` | 1.6.0.0.0.1+really1.6.0 | https://github.com/webmproject/libwebp |
| `libxau` | 1.0.12-2 | https://xorg.freedesktop.org/ |
| `libxcb` | 1.17.0-1 | https://xcb.freedesktop.org/ |
| `libxdmcp` | 1.1.5-2 | https://xorg.freedesktop.org/ |
| `libxml2` | 2.15.4-1 | https://gitlab.gnome.org/GNOME/libxml2/-/wikis/home |
| `littlecms` | 2.20 | http://www.littlecms.com/ |
| `lsof` | 4.99.7 | https://github.com/lsof-org/lsof |
| `m4` | 1.4.21 | https://www.gnu.org/software/m4/m4.html |
| `make` | 4.4.1-1 | https://www.gnu.org/software/make/ |
| `ncurses` | 6.6.20260307+really6.5.20250830 | https://invisible-island.net/ncurses/ |
| `ncurses-ui-libs` | 6.6.20260307+really6.5.20250830 | https://invisible-island.net/ncurses/ |
| `netcat-openbsd` | 1.239-1-0 | https://packages.debian.org/sid/netcat-openbsd |
| `nodejs` | 26.14.0 | https://nodejs.org/ |
| `npm` | 12.2.3 | https://docs.npmjs.com/cli/ |
| `oniguruma` | 6.9.10-1 | https://github.com/kkos/oniguruma |
| `onnxruntime` | 1.32.0 | https://onnxruntime.ai/ |
| `openjpeg` | 2.5.4 | https://www.openjpeg.org/ |
| `openssh` | 10.6p1-3 | https://www.openssh.com/ |
| `openssh-sftp-server` | 10.6p1-3 | https://www.openssh.com/ |
| `openssl` | 1:3.6.5 | https://www.openssl.org/ |
| `patch` | 2.8.1 | https://savannah.gnu.org/projects/patch/ |
| `pcre2` | 10.49 | https://pcre2project.github.io/pcre2/ |
| `postgresql` | 18.7 | https://www.postgresql.org |
| `procps` | 4.0.7-2 | https://gitlab.com/procps-ng/procps |
| `protobuf` | 2:36.2-1 | https://github.com/protocolbuffers/protobuf |
| `proot` | 5.1.107.102 | https://github.com/termux/proot |
| `psmisc` | 23.7-1 | https://gitlab.com/psmisc/psmisc |
| `python` | 3.14.8 | https://python.org/ |
| `python-numpy` | 2.5.5 | https://numpy.org/ |
| `python-onnxruntime` | 1.32.0 | https://onnxruntime.ai/ |
| `python-pillow` | 13.0.0 | https://python-pillow.org/ |
| `python-pip` | 26.3 | https://pip.pypa.io/ |
| `readline` | 8.3.6 | https://tiswww.case.edu/php/chet/readline/rltop.html |
| `resolv-conf` | 1.3 | https://man7.org/linux/man-pages/man5/resolv.conf.5.html |
| `ripgrep` | 15.2.0 | https://github.com/BurntSushi/ripgrep |
| `sed` | 4.10 | https://www.gnu.org/software/sed/ |
| `sqlite` | 3.54.1-1 | https://www.sqlite.org |
| `tar` | 1.35-3 | https://www.gnu.org/software/tar/ |
| `termux-am` | 0.8.1 | https://github.com/termux/TermuxAm |
| `termux-am-socket` | 1.5.0-1 | https://github.com/termux/termux-am-socket |
| `termux-auth` | 1.5.0-1 | https://github.com/termux/termux-auth |
| `termux-core` | 0.4.0-1 | https://github.com/termux/termux-core-package |
| `termux-exec` | 1:2.5.0-1 | https://github.com/termux/termux-exec-package |
| `termux-licenses` | 2.2 | https://github.com/termux/termux-packages |
| `termux-tools` | 1.46.0+really1.45.0-1 | https://termux.dev/ |
| `traceroute` | 2.1.6-1 | https://traceroute.sourceforge.net/ |
| `unzip` | 6.0-10 | https://sourceforge.net/projects/infozip/ |
| `util-linux` | 2.42.4 | https://en.wikipedia.org/wiki/Util-linux |
| `xorg-util-macros` | 1.20.2 | https://xorg.freedesktop.org/ |
| `xorgproto` | 2026.1 | https://xorg.freedesktop.org/ |
| `xz-utils` | 5.8.4 | https://tukaani.org/xz/ |
| `zip` | 3.0-7 | https://sourceforge.net/projects/infozip/ |
| `zlib` | 1.3.2 | https://www.zlib.net/ |
| `zstd` | 1.5.7-1 | https://github.com/facebook/zstd |

本次新增的 39 个包中，`python-numpy` 为 BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0，`python-pillow` 为 MIT-CMU（旧称 HPND），`onnxruntime` / `python-onnxruntime` 为 MIT，`glib` 为 LGPL-2.1-or-later，`libimagequant` 为 GPL（上游另提供商业许可）；其余包以上游项目为准。GPL 组件按本节开头提供对应源码或书面要约；完整许可证文本可从各 deb 的 `usr/share/doc/<包>/copyright` 取得。

### 兼容层（外部 Linux 程序）与最小 glibc 运行库

- 本仓库新增的 bee-exec-foreign.c / linux-run / termux-exec 补丁：Apache-2.0（同本仓库许可证）。
- proot 5.1.107.102：GPL-2.0-or-later，按独立进程启动、不链接进 App；对应源码为 Termux 打包的上游 https://github.com/termux/proot （tag v5.1.107.102）与 https://github.com/termux/termux-packages 的构建脚本。源码未修改；我们分发的二进制经 patchelf 改写 RUNPATH，构建脚本见本仓库 deploy/android-runtime/build.mjs。
- libtalloc 2.5.0：上游 LGPL-3.0-or-later；随包的 Termux 构建声明为 GPL-3.0（见包内 usr/share/doc/libtalloc/copyright 与 termux-packages 的 TERMUX_PKG_LICENSE），以随包声明为准。
- usr/lib/bee-sysroot/：Debian 13（trixie）arm64 运行库，未修改，仅保留 loader 与运行期 .so
  （`lib/ld-musl-aarch64.so.1` 是 `musl` 包的 `aarch64-linux-musl/libc.so`，deb 里本是软链，这里落成真实文件）：

| 包 | 版本 | 许可证 | 上游 |
| --- | --- | --- | --- |
| `libc6` | 2.41-12+deb13u5 | LGPL-2.1-or-later | https://www.gnu.org/software/libc/ |
| `libc-bin` | 2.41-12+deb13u5 | LGPL-2.1-or-later | https://www.gnu.org/software/libc/ |
| `libcrypt1` | 1:4.4.38-1 | LGPL-2.1-or-later | https://github.com/besser82/libxcrypt |
| `libgcc-s1` | 14.2.0-19 | GPL-3.0-or-later WITH GCC-exception-3.1 | https://gcc.gnu.org/ |
| `libstdc++6` | 14.2.0-19 | GPL-3.0-or-later WITH GCC-exception-3.1 | https://gcc.gnu.org/ |
| `zlib1g` | 1:1.3.dfsg+really1.3.1-1+deb13u1 | Zlib | https://zlib.net/ |
| `libssl3t64` | 3.5.9-1~deb13u1 | Apache-2.0 | https://www.openssl.org/ |
| `libselinux1` | 3.8.1-1 | public-domain | https://selinuxproject.org/ |
| `libpcre2-8-0` | 10.46-1~deb13u3 | BSD-3-Clause | https://www.pcre.org/ |
| `libacl1` | 2.3.2-2+b1 | LGPL-2.1-or-later | https://savannah.nongnu.org/projects/acl/ |
| `libattr1` | 1:2.5.2-3 | LGPL-2.1-or-later | https://savannah.nongnu.org/projects/attr/ |
| `libtinfo6` | 6.5+20250216-2 | X11-style (MIT-like) | https://invisible-island.net/ncurses/ |
| `musl` | 1.2.5-3.1~deb13u1 | MIT | https://musl.libc.org/ |

sysroot 的完整许可证文本可从各 deb 的 usr/share/doc/<包>/copyright 取得（构建后不随包保留 doc 目录）。

Android 主机版 :script 进程使用 BeanShell 3.0.0（Apache-2.0，io.github.beanshell:bsh:3.0.0）执行脚本，并用 DexMaker 2.28.6（Apache-2.0，com.linkedin.dexmaker:dexmaker:2.28.6，传递依赖 com.jakewharton.android.repackaged:dalvik-dx:9.0.0_r3）在运行时生成抽象类子类。BeanShell 官方 jar 原样使用，未打 ClassValue 补丁；Android 14 以下不启动 :script。DexMaker 仅在 App 进程内生成回调子类，不下载外部代码。

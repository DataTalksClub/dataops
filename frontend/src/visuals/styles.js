// The visuals stylesheet, ported from Valeria's carousel renderer (lib/base.css).
// Colours and fonts come from the brand as CSS variables (see theme and font rules in index.js);
// everything inside .content scales with --k, which the page script lowers until nothing overflows.
//
// This is the design of an exported image at fixed pixel sizes, rendered in its own document
// (a sandboxed iframe or an export canvas), not portal UI: it does not use the dakit tokens.
// It is kept as plain strings, one rule per line, so it reads like CSS and stays a single
// isomorphic module that the browser and Node import alike.

export const BASE_CSS = [
  '* { box-sizing: border-box; margin: 0; padding: 0; }',
  'body { display: flex; flex-direction: column; align-items: flex-start; gap: 40px; }',

  '.slide {',
  '  width: var(--W); height: var(--H);',
  '  position: relative; overflow: hidden;',
  '  display: flex; flex-direction: column;',
  '  padding: 64px 88px 60px;',
  '  background: var(--bg); color: var(--ink);',
  '  font-family: var(--font-body); font-weight: var(--body-weight);',
  '  -webkit-font-smoothing: antialiased;',
  '  break-after: page;',
  '}',

  // Header and footer: identical on every slide
  '.watermark { position: absolute; right: -110px; bottom: -90px; width: 620px; height: 640px; color: var(--ink); opacity: 0.07;',
  '  pointer-events: none; z-index: 0; }',
  '.watermark svg { width: 100%; height: 100%; display: block; }',
  '.hdr, .content, .ftr, .xr-band, .xr-foot { position: relative; z-index: 1; }',
  '.hdr { display: flex; align-items: center; gap: 22px; flex: none; }',
  '.hdr-img { width: 76px; height: 76px; object-fit: cover; }',
  '.circle { border-radius: 50%; box-shadow: 0 0 0 4px var(--accent-ring); }',
  '.rounded { border-radius: 16px; }',
  '.mask { display: block; flex: none; color: var(--logo); }',
  '.mask svg { display: block; width: 100%; height: 100%; }',
  '.hdr-name { font-family: var(--font-head); font-weight: 700; font-size: 30px; letter-spacing: -0.01em; line-height: 1.2; }',
  '.hdr-meta { font-size: 24px; color: var(--muted); line-height: 1.3; }',

  '.ftr { flex: none; }',
  '.prog { height: 6px; border-radius: 3px; background: var(--rule); overflow: hidden; }',
  '.prog i { display: block; height: 100%; background: var(--prog); }',
  '.ftr-row { display: flex; justify-content: space-between; margin-top: 20px; font-family: var(--font-mono); font-size: 24px; letter-spacing: 0.04em;',
  '  color: var(--muted); }',
  '.swipe-mini { color: var(--ink); }',

  '.content { --k: 1; flex: 1; min-height: 0; display: flex; flex-direction: column; justify-content: center; padding: 36px 0; position: relative; }',
  '.stack { display: flex; flex-direction: column; }',

  // Shared text styles
  'mark { text-decoration: var(--mark-line); text-decoration-thickness: 0.07em; text-underline-offset: 0.14em; background: var(--mark-bg); color: var(--mark-ink);',
  '  padding: 0 var(--mark-pad); border-radius: 0.12em; -webkit-box-decoration-break: clone; box-decoration-break: clone; }',
  'code { font-family: var(--font-mono); font-size: 0.86em; background: var(--card); padding: 0 0.2em; border-radius: 0.2em; }',

  '.kicker { font-size: calc(var(--k) * 28px); margin-bottom: calc(var(--k) * 30px); line-height: 1.3; }',
  '.kicker.mono { font-family: var(--font-mono); text-transform: uppercase; letter-spacing: 0.14em; color: var(--kicker); }',
  '.kicker.caps { font-family: var(--font-head); font-weight: 700; text-transform: uppercase; letter-spacing: 0.14em; color: var(--kicker);',
  '  font-size: calc(var(--k) * 26px); }',
  '.kicker.pill { align-self: flex-start; font-family: var(--font-head); font-weight: 700; font-size: calc(var(--k) * 34px); background: var(--accent);',
  '  color: var(--accent-ink); padding: calc(var(--k) * 10px) calc(var(--k) * 24px); border-radius: 16px; }',

  'h1, h2, .h1, .h-cover, .h-statement { font-family: var(--font-head); font-weight: var(--head-weight); letter-spacing: var(--head-tracking); }',
  '.h-cover { font-size: calc(var(--k) * 128px); line-height: 1.0; }',
  '.h-statement { font-size: calc(var(--k) * 96px); line-height: 1.06; }',
  '.h1 { font-size: calc(var(--k) * 80px); line-height: 1.06; }',
  '.lede { font-size: calc(var(--k) * 46px); line-height: 1.32; color: var(--soft); margin-top: calc(var(--k) * 40px); }',
  '.body { font-size: calc(var(--k) * 46px); line-height: 1.38; color: var(--soft); margin-top: calc(var(--k) * 40px); }',
  '.caption { font-size: calc(var(--k) * 36px); line-height: 1.35; color: var(--muted); margin-top: calc(var(--k) * 32px); }',
  '.source { font-family: var(--font-mono); font-size: calc(var(--k) * 26px); color: var(--muted); margin-top: calc(var(--k) * 40px); line-height: 1.4; }',

  // cover
  '.swipe { align-self: flex-start; margin-top: calc(var(--k) * 64px); background: var(--accent); color: var(--accent-ink); font-family: var(--font-head);',
  '  font-weight: 700; font-size: calc(var(--k) * 36px); padding: calc(var(--k) * 20px) calc(var(--k) * 36px); border-radius: 999px; }',
  '.swipe .arrow { margin-left: 0.2em; }',

  // stat
  '.stat-value { white-space: nowrap; font-family: var(--font-head); font-weight: var(--head-weight); font-size: calc(var(--k) * 320px); line-height: 0.92;',
  '  letter-spacing: -0.05em; }',
  '.stat-label { font-family: var(--font-head); font-weight: 600; font-size: calc(var(--k) * 56px); line-height: 1.16; margin-top: calc(var(--k) * 36px);',
  '  letter-spacing: -0.015em; }',

  // stats-row
  '.stats { display: grid; gap: calc(var(--k) * 28px); margin-top: calc(var(--k) * 56px); }',
  '.stats.n2 { grid-template-columns: 1fr 1fr; }',
  '.stats.n3 { grid-template-columns: 1fr 1fr 1fr; }',
  '.stat-cell { background: var(--card); border-radius: 28px; padding: calc(var(--k) * 36px); }',
  '.stat-cell-value { font-family: var(--font-head); font-weight: var(--head-weight); font-size: calc(var(--k) * 120px); line-height: 1; letter-spacing: -0.04em; }',
  '.stat-cell-label { font-size: calc(var(--k) * 36px); line-height: 1.3; margin-top: calc(var(--k) * 18px); color: var(--soft); }',

  // steps
  '.steps { list-style: none; margin-top: calc(var(--k) * 56px); display: flex; flex-direction: column; gap: calc(var(--k) * 40px); }',
  '.step { display: grid; grid-template-columns: calc(var(--k) * 84px) 1fr; gap: calc(var(--k) * 32px); align-items: start; }',
  '.num { width: calc(var(--k) * 84px); height: calc(var(--k) * 84px); border-radius: 50%; background: var(--accent); color: var(--accent-ink);',
  '  font-family: var(--font-head); font-weight: 800; font-size: calc(var(--k) * 40px); display: flex; align-items: center; justify-content: center; }',
  '.step-title { font-family: var(--font-head); font-weight: var(--sub-weight); font-size: calc(var(--k) * 48px); line-height: 1.16; letter-spacing: -0.015em;',
  '  padding-top: calc(var(--k) * 10px); }',
  '.step-body { font-size: calc(var(--k) * 38px); line-height: 1.35; color: var(--soft); margin-top: calc(var(--k) * 10px); }',

  // compare
  '.cmp { display: grid; grid-template-columns: 1fr 1fr; gap: calc(var(--k) * 28px); margin-top: calc(var(--k) * 56px); }',
  '.col { border: var(--bw) solid var(--rule); border-radius: 28px; padding: calc(var(--k) * 36px); }',
  '.col.win { background: var(--card-strong); border-color: var(--accent); }',
  '.col-label { font-family: var(--font-mono); text-transform: uppercase; letter-spacing: 0.12em; font-size: calc(var(--k) * 26px); color: var(--muted); }',
  '.col.win .col-label { color: var(--ink); }',
  '.col-item { display: grid; grid-template-columns: calc(var(--k) * 44px) 1fr; font-size: calc(var(--k) * 38px); line-height: 1.3;',
  '  margin-top: calc(var(--k) * 26px); }',
  '.tick { font-weight: 700; color: var(--muted); }',
  '.col.win .tick { color: var(--ink); }',

  // diagram
  '.flow { margin-top: calc(var(--k) * 56px); display: flex; flex-direction: column; align-items: flex-start; position: relative; padding-right: 150px; }',
  '.node { width: 100%; border: var(--bw) solid var(--node-border); border-radius: 26px; padding: calc(var(--k) * 28px) calc(var(--k) * 36px);',
  '  background: var(--node-bg); position: relative; z-index: 1; }',
  '.node.hl { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); }',
  '.node-label { font-family: var(--font-head); font-weight: var(--sub-weight); font-size: calc(var(--k) * 46px); line-height: 1.15; letter-spacing: -0.015em; }',
  '.node-sub { font-size: calc(var(--k) * 34px); line-height: 1.3; margin-top: calc(var(--k) * 8px); opacity: 0.85; }',
  '.flow-arrow { height: calc(var(--k) * 72px); margin-left: calc(var(--k) * 60px); border-left: 4px solid var(--ink); position: relative; }',
  '.flow-arrow::after { content: ""; position: absolute; left: -14px; bottom: -2px; border: 12px solid transparent; border-top: 16px solid var(--ink);',
  '  border-bottom: 0; }',
  '.flow-arrow span { position: absolute; left: calc(var(--k) * 28px); top: 50%; transform: translateY(-50%); font-family: var(--font-mono);',
  '  font-size: calc(var(--k) * 26px); color: var(--muted); white-space: nowrap; }',
  '.loop-svg { position: absolute; inset: 0; overflow: visible; pointer-events: none; }',
  '.loop-label { position: absolute; font-family: var(--font-mono); font-size: calc(var(--k) * 26px); color: var(--kicker); text-align: center; line-height: 1.25;',
  '  width: 140px; }',

  // code
  '.codebox { margin-top: calc(var(--k) * 48px); background: var(--code-bg); color: var(--code-ink); border-radius: 28px; padding: calc(var(--k) * 40px);',
  '  position: relative; }',
  '.codebox pre { font-family: var(--font-mono); font-size: calc(var(--k) * 34px); line-height: 1.5; white-space: pre-wrap; word-break: break-word; }',
  '.code-lang { font-family: var(--font-mono); font-size: 22px; letter-spacing: 0.12em; text-transform: uppercase; opacity: 0.6;',
  '  margin-bottom: calc(var(--k) * 20px); }',

  // quote
  '.qmark { font-family: var(--font-head); font-weight: 800; font-size: calc(var(--k) * 240px); line-height: 0.7; color: var(--kicker);',
  '  height: calc(var(--k) * 120px); }',
  '.quote { font-family: var(--font-head); font-weight: 600; font-size: calc(var(--k) * 62px); line-height: 1.2; letter-spacing: -0.02em;',
  '  margin-top: calc(var(--k) * 24px); }',
  '.q-author { display: flex; align-items: center; gap: 24px; margin-top: calc(var(--k) * 56px); }',
  '.q-author img { width: calc(var(--k) * 104px); height: calc(var(--k) * 104px); border-radius: 50%; object-fit: cover; }',
  '.q-name { font-family: var(--font-head); font-weight: var(--sub-weight); font-size: calc(var(--k) * 36px); }',
  '.q-role { font-size: calc(var(--k) * 30px); color: var(--muted); margin-top: 4px; }',

  // image
  '.img-wrap { margin-top: calc(var(--k) * 40px); border-radius: 24px; overflow: hidden; border: 3px solid var(--rule); background: var(--card); }',
  '.img-wrap img { display: block; width: 100%; max-height: calc(var(--k) * 760px); object-fit: contain; }',

  // outro
  '.url { align-self: flex-start; margin-top: calc(var(--k) * 48px); font-family: var(--font-mono); font-size: calc(var(--k) * 32px); line-height: 1.35;',
  '  background: var(--accent); color: var(--accent-ink); padding: calc(var(--k) * 16px) calc(var(--k) * 28px); border-radius: 14px; overflow-wrap: anywhere; }',
  '.action { margin-top: calc(var(--k) * 48px); font-size: calc(var(--k) * 34px); line-height: 1.35; color: var(--muted); }',

  // X resource image: a dark title band, an optional flow strip, then numbered sections.
  // Shown about 360px wide on a phone, so body text stays at 36px or more (a third of that on screen).
  '.xr { padding: 0; }',
  '.xr-band { --k: 1; display: flex; flex-direction: column; background: var(--bg); color: var(--ink); padding: 60px 72px 52px; flex: none; }',
  '.xr-band .kicker { margin-bottom: 20px; }',
  '.xr-title { font-family: var(--font-head); font-weight: var(--head-weight); letter-spacing: var(--head-tracking); font-size: 92px; line-height: 1.0; }',
  '.xr-sub { font-size: 40px; line-height: 1.25; color: var(--soft); margin-top: 18px; }',
  '.xr .content { padding: 44px 72px 28px; justify-content: center; }',
  '.xr-flow { display: flex; flex-wrap: wrap; white-space: nowrap; align-items: center; gap: calc(var(--k) * 16px); margin-bottom: calc(var(--k) * 44px); }',
  '.xr-flow-node { font-family: var(--font-head); font-weight: var(--sub-weight); font-size: calc(var(--k) * 46px); border: var(--bw) solid var(--node-border);',
  '  background: var(--node-bg); border-radius: 18px; padding: calc(var(--k) * 12px) calc(var(--k) * 24px); line-height: 1.2; }',
  '.xr-flow-node.hl { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); }',
  '.xr-flow-arrow { font-size: calc(var(--k) * 48px); font-weight: 700; color: var(--muted); }',
  '.xr-flow-loop { flex-basis: 100%; white-space: normal; font-family: var(--font-mono); font-size: calc(var(--k) * 34px); color: var(--kicker);',
  '  margin-top: calc(var(--k) * 4px); }',
  '.xr-sections { display: flex; flex-direction: column; gap: calc(var(--k) * 40px); }',
  '.xr-sections.grid { display: grid; grid-template-columns: 1fr 1fr; gap: calc(var(--k) * 24px); }',
  '.xr-sections.grid .xr-sec { display: block; background: var(--card); border-radius: 28px; padding: calc(var(--k) * 30px); }',
  '.xr-sections.grid .num { float: left; margin: calc(var(--k) * 4px) calc(var(--k) * 16px) 0 0; width: calc(var(--k) * 56px); height: calc(var(--k) * 56px);',
  '  font-size: calc(var(--k) * 28px); }',
  '.xr-sections.grid .xr-body { clear: left; margin-top: calc(var(--k) * 14px); }',
  '.xr-sec { display: grid; grid-template-columns: calc(var(--k) * 72px) 1fr; gap: calc(var(--k) * 28px); }',
  '.xr-sec .num { width: calc(var(--k) * 72px); height: calc(var(--k) * 72px); font-size: calc(var(--k) * 34px); }',
  '.xr-h { font-family: var(--font-head); font-weight: var(--sub-weight); font-size: calc(var(--k) * 56px); line-height: 1.1; letter-spacing: -0.015em;',
  '  padding-top: calc(var(--k) * 6px); }',
  '.xr-body, .xr-sec li { font-size: calc(var(--k) * 46px); line-height: 1.28; color: var(--soft); }',
  '.xr-body { margin-top: calc(var(--k) * 10px); }',
  '.xr-sec ul { list-style: none; margin-top: calc(var(--k) * 10px); }',
  '.xr-sec li { padding-left: 1em; position: relative; }',
  '.xr-sec li + li { margin-top: calc(var(--k) * 6px); }',
  '.xr-sec li::before { content: ""; position: absolute; left: 0.15em; top: 0.55em; width: 0.32em; height: 0.32em; border-radius: 50%; background: var(--kicker); }',
  '.xr-foot { flex: none; margin: 0 72px 44px; padding-top: 26px; border-top: 3px solid var(--rule); display: flex; align-items: center; gap: 20px; }',
  '.xr-foot-img { width: 68px; height: 68px; object-fit: cover; }',
  '.xr-foot-img.circle { box-shadow: 0 0 0 3px var(--accent-ring); }',
  '.xr-foot-who { display: flex; flex-direction: column; }',
  '.xr-foot-name { font-family: var(--font-head); font-weight: 700; font-size: 30px; line-height: 1.2; }',
  '.xr-handle { font-size: 26px; color: var(--muted); }',
  '.xr-save { margin-left: auto; font-family: var(--font-mono); font-size: 26px; color: var(--muted); }',
  // person
  '.person-photo { width: calc(var(--k) * 360px); height: calc(var(--k) * 360px); object-fit: cover; border-radius: 36px; margin-bottom: calc(var(--k) * 48px);',
  '  box-shadow: 0 0 0 6px var(--accent-ring); }',
  '.person-role { font-family: var(--font-mono); font-size: calc(var(--k) * 30px); color: var(--kicker); margin-top: calc(var(--k) * 20px); line-height: 1.35; }',

  // icons (Lucide), node icons and sub-item chips: carousel and X image
  '.ico { display: inline-flex; width: 1em; height: 1em; }',
  '.ico svg { width: 100%; height: 100%; }',
  '.num .ico { width: 0.62em; height: 0.62em; font-size: 1.6em; }',
  '.node.has-ico { display: grid; grid-template-columns: auto 1fr; gap: calc(var(--k) * 26px); align-items: center; }',
  '.node-ico { width: calc(var(--k) * 88px); height: calc(var(--k) * 88px); border-radius: 22px; background: var(--card-strong); color: var(--kicker);',
  '  display: flex; align-items: center; justify-content: center; font-size: calc(var(--k) * 50px); }',
  '.node.hl .node-ico { background: var(--accent-ink); color: var(--accent); }',
  '.chips { display: flex; flex-wrap: wrap; gap: calc(var(--k) * 12px); margin-top: calc(var(--k) * 16px); }',
  '.chip { font-size: calc(var(--k) * 34px); line-height: 1.2; padding: calc(var(--k) * 8px) calc(var(--k) * 18px); border-radius: 12px; background: var(--card);',
  '  border: 2px solid var(--rule); }',
  '.node.hl .chip { background: transparent; border-color: currentColor; }',

  // X layouts. Base sizes are large: the image shows about 360px wide on a phone.
  '.xr-caption { font-size: calc(var(--k) * 38px); line-height: 1.3; color: var(--muted); margin-top: calc(var(--k) * 32px); }',
  '.xr .source { font-size: calc(var(--k) * 28px); }',

  // diagram
  '.xr-diagram { margin-top: 0; padding-right: 160px; }',
  '.xr-diagram .node-label { font-size: calc(var(--k) * 50px); }',
  '.xr-diagram .node-sub { font-size: calc(var(--k) * 40px); }',
  '.xr-diagram .chip { font-size: calc(var(--k) * 38px); }',
  '.xr-diagram .flow-arrow { height: calc(var(--k) * 64px); }',
  '.xr-diagram .flow-arrow span { font-size: calc(var(--k) * 30px); }',
  '.xr .loop-label { font-size: calc(var(--k) * 30px); }',

  // timeline
  '.xr-timeline { position: relative; display: flex; flex-direction: column; gap: calc(var(--k) * 36px); }',
  '.xr-timeline::before { content: ""; position: absolute; left: calc(var(--k) * 52px - 2px); top: calc(var(--k) * 40px); bottom: calc(var(--k) * 40px); width: 4px;',
  '  background: var(--rule); }',
  '.tl-item { display: grid; grid-template-columns: calc(var(--k) * 104px) 1fr; gap: calc(var(--k) * 30px); align-items: start; position: relative; }',
  '.tl-marker { width: calc(var(--k) * 104px); height: calc(var(--k) * 104px); border-radius: 50%; background: var(--bg); border: 4px solid var(--accent);',
  '  color: var(--ink); font-family: var(--font-head); font-weight: 800; font-size: calc(var(--k) * 36px); display: flex; align-items: center;',
  '  justify-content: center; text-align: center; line-height: 1.05; }',
  '.tl-marker .ico { font-size: calc(var(--k) * 48px); color: var(--kicker); }',
  '.tl-text { padding-top: calc(var(--k) * 10px); }',
  '.tl-when { font-family: var(--font-mono); font-size: calc(var(--k) * 28px); color: var(--kicker); text-transform: uppercase; letter-spacing: 0.08em;',
  '  margin-bottom: calc(var(--k) * 6px); }',

  // checklist
  '.xr-check { display: flex; flex-direction: column; gap: calc(var(--k) * 30px); }',
  '.ck-item { display: grid; grid-template-columns: calc(var(--k) * 72px) 1fr; gap: calc(var(--k) * 28px); align-items: start; font-size: calc(var(--k) * 48px);',
  '  line-height: 1.25; font-weight: 500; }',
  '.ck-box { width: calc(var(--k) * 64px); height: calc(var(--k) * 64px); border-radius: 14px; background: var(--accent); color: var(--accent-ink); display: flex;',
  '  align-items: center; justify-content: center; font-weight: 800; font-size: calc(var(--k) * 40px); margin-top: calc(var(--k) * -4px); }',

  // compare
  '.xr-cmp { margin-top: 0; }',
  '.xr-cmp .col-label { font-size: calc(var(--k) * 30px); }',
  '.xr-cmp .col-item { font-size: calc(var(--k) * 42px); }',

  // stats
  '.xr-stats { display: grid; gap: calc(var(--k) * 24px); }',
  '.xr-stats.n2 { grid-template-columns: 1fr; }',
  '.xr-stats.n3 { grid-template-columns: 1fr; }',
  '.xr-stats.n4 { grid-template-columns: 1fr 1fr; }',
  '.xr-stat { background: var(--card); border-radius: 28px; padding: calc(var(--k) * 36px) calc(var(--k) * 40px); }',
  '.xr-stat-v { font-family: var(--font-head); font-weight: var(--head-weight); font-size: calc(var(--k) * 150px); line-height: 0.95; letter-spacing: -0.04em; }',
  '.xr-stats.n4 .xr-stat-v { font-size: calc(var(--k) * 110px); }',
  '.xr-stat-l { font-size: calc(var(--k) * 42px); line-height: 1.25; margin-top: calc(var(--k) * 14px); color: var(--soft); }',

  // table
  '.xr-table { width: 100%; border-collapse: separate; border-spacing: 0; font-size: calc(var(--k) * 40px); line-height: 1.22; }',
  '.xr-table th { text-align: left; font-family: var(--font-mono); font-weight: 500; font-size: calc(var(--k) * 28px); text-transform: uppercase;',
  '  letter-spacing: 0.06em; color: var(--muted); padding: 0 calc(var(--k) * 20px) calc(var(--k) * 18px); border-bottom: 3px solid var(--ink); }',
  '.xr-table td { padding: calc(var(--k) * 22px) calc(var(--k) * 20px); border-bottom: 2px solid var(--rule); vertical-align: top; }',
  '.xr-table td:first-child { font-family: var(--font-head); font-weight: var(--sub-weight); }',
  '.xr-table tr:nth-child(odd) td { background: var(--card); }',
  '.xr-table th:first-child, .xr-table td:first-child { padding-left: calc(var(--k) * 16px); }',

  // quote
  '.xr-quote { font-size: calc(var(--k) * 72px); }',

  // X image cover (first image of an X carousel)
  '.layout-cover .content { justify-content: center; }',
  '.xr-cover-title { font-family: var(--font-head); font-weight: var(--head-weight); letter-spacing: var(--head-tracking); font-size: calc(var(--k) * 120px);',
  '  line-height: 1.0; }',
  '.xr-cover-sub { font-size: calc(var(--k) * 48px); line-height: 1.25; color: var(--soft); margin-top: calc(var(--k) * 36px); }',
  '.layout-cover .xr-foot { border-top-color: var(--rule); }',

  // X carousel: landscape 1350 x 1080. Less height, more width: diagrams run left to right.
  '.xr.landscape .xr-band { padding: 48px 72px 40px; }',
  '.xr.landscape .xr-title { font-size: 76px; }',
  '.xr.landscape .content { padding: 36px 72px 24px; }',
  '.xr.landscape .xr-foot { margin-bottom: 36px; padding-top: 20px; }',
  '.landscape .xr-diagram { flex-direction: row; align-items: stretch; padding-right: 0; }',
  '.landscape .xr-diagram[data-loop] { padding-bottom: calc(var(--k) * 120px); }',
  '.landscape .xr-diagram .node { flex: 1; width: auto; display: flex; flex-direction: column; justify-content: center; }',
  '.landscape .xr-diagram .node.has-ico { display: flex; gap: calc(var(--k) * 18px); align-items: flex-start; }',
  '.landscape .xr-diagram .flow-arrow { flex: none; width: calc(var(--k) * 110px); height: auto; margin: 0; border-left: 0; align-self: center; height: 4px;',
  '  background: var(--ink); }',
  '.landscape .xr-diagram .flow-arrow::after { left: auto; right: -2px; bottom: auto; top: -10px; border: 12px solid transparent;',
  '  border-left: 16px solid var(--ink); border-right: 0; }',
  '.landscape .xr-diagram .flow-arrow span { left: 50%; top: auto; bottom: calc(var(--k) * 18px); transform: translateX(-50%); white-space: normal;',
  '  width: calc(var(--k) * 110px); text-align: center; line-height: 1.15; }',
  '.landscape .xr-stats.n2 { grid-template-columns: 1fr 1fr; }',
  '.landscape .xr-stats.n3 { grid-template-columns: 1fr 1fr 1fr; }',
  '.landscape .xr-stats.n3 .xr-stat-v { font-size: calc(var(--k) * 110px); }',
  '.landscape .xr-quote { font-size: calc(var(--k) * 64px); }',

  // X layouts used as carousel slides (timeline, table, checklist, grid)
  '.slide-body { margin-top: calc(var(--k) * 52px); }',
  '.slide-body .xr-h { font-size: calc(var(--k) * 48px); }',
  '.slide-body .xr-body, .slide-body .xr-sec li { font-size: calc(var(--k) * 40px); }',
  '.slide-body .ck-item { font-size: calc(var(--k) * 46px); }',

  // event card
  '.ev-card { display: grid; grid-template-columns: auto 1fr; gap: calc(var(--k) * 40px); align-items: center; background: var(--card);',
  '  border: var(--bw) solid var(--rule); border-radius: 32px; padding: calc(var(--k) * 36px); }',
  '.ev-date { width: calc(var(--k) * 200px); border-radius: 26px; overflow: hidden; text-align: center; background: var(--bg);',
  '  border: var(--bw) solid var(--accent); }',
  '.ev-month { background: var(--accent); color: var(--accent-ink); font-family: var(--font-head); font-weight: 700; text-transform: uppercase;',
  '  letter-spacing: 0.12em; font-size: calc(var(--k) * 34px); padding: calc(var(--k) * 10px) 0; }',
  '.ev-day { font-family: var(--font-head); font-weight: var(--head-weight); font-size: calc(var(--k) * 120px); line-height: 1.1;',
  '  padding-bottom: calc(var(--k) * 8px); letter-spacing: -0.03em; }',
  '.ev-weekday { font-family: var(--font-head); font-weight: var(--sub-weight); font-size: calc(var(--k) * 46px); line-height: 1.15; }',
  '.ev-time { font-family: var(--font-head); font-weight: var(--head-weight); font-size: calc(var(--k) * 66px); line-height: 1.1; margin-top: calc(var(--k) * 8px);',
  '  letter-spacing: -0.02em; }',
  '.ev-where { font-size: calc(var(--k) * 40px); color: var(--soft); margin-top: calc(var(--k) * 10px); line-height: 1.25; }',
  '.ev-agenda { margin-top: calc(var(--k) * 44px); gap: calc(var(--k) * 22px); }',
  '.ev-agenda .ck-item { font-size: calc(var(--k) * 42px); }',
  '.ev-host { margin-top: calc(var(--k) * 44px); }',
  '.slide-body .ev-time { font-size: calc(var(--k) * 60px); }',

].join("\n");

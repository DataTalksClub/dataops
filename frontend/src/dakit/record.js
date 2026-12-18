/* dakit 0.2.0 77b9b32 */
/* dakit record detail (docs/record-detail.md): one record on a page, in a
   dialog body or in a split detail pane, always in the same order: the way
   back, what it is, where it stands, the one next step, the facts, then
   sections and history.

     dakitRecord.headMarkup({ back, context, title, status, facts, primary, secondary, more })
     dakitRecord.nextMarkup({ text, meta, action })          the next step, said once
     dakitRecord.factsMarkup([[term, value], ...])           .dk-dl key facts
     dakitRecord.sectionMarkup({ title, bodyHtml })          a titled section
     dakitRecord.disclosureMarkup({ title, meta, bodyHtml }) secondary material, closed
     dakitRecord.markup({ headHtml, nextHtml, asideHtml, mainHtml, documentHtml })
     dakitRecord.record / head / next / facts / section / disclosure   DOM twins

   The builder holds the action rules so a screen cannot drift from them:
   one filled primary, at most two secondary buttons, everything else (and
   every destructive action) in the More menu, danger items last. Building a
   More menu arms one delegated listener per document: the trigger toggles
   it, Escape and an outside press close it, arrow keys move between items.

   Text options are escaped. Options ending in `Html` take markup the app
   built. `attributes` takes application-authored attribute markup only.

   Classic script with an idempotent global guard, like collection.js. Pass
   `document` to build into another document (tests, iframes). */
(function () {
  "use strict";
  if (globalThis.dakitRecord) return;

  var BACK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>';
  var CHEVRON = '<svg class="dk-disclosure__chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>';
  var DOTS = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>';
  var TONES = { success: 1, warning: 1, danger: 1, info: 1 };
  var MAX_SECONDARY = 2;
  var armed = typeof WeakSet === "function" ? new WeakSet() : null;

  function escape(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function docOf(options) { return (options && options.document) || globalThis.document; }
  function list(value) { return value == null ? [] : (Array.isArray(value) ? value : [value]).filter(Boolean); }
  function attrs(value) { return value ? " " + value : ""; }

  function closeMenu(trigger, focus) {
    var menu = trigger.parentNode && trigger.parentNode.querySelector(".dk-menu");
    if (menu) menu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    if (focus) trigger.focus();
  }
  // The menu hangs from the action row's end. When that row is short and
  // sits at the record's start (wrapped under the title on a phone), the
  // menu would run off the record's start edge: hang it from the row's
  // start instead.
  function placeMenu(trigger, menu) {
    menu.removeAttribute("data-align");
    if (typeof menu.getBoundingClientRect !== "function") return;
    var record = typeof trigger.closest === "function" ? trigger.closest(".dk-record") : null;
    var edge = record ? record.getBoundingClientRect().left : 0;
    if (menu.getBoundingClientRect().left < edge) menu.setAttribute("data-align", "start");
  }
  function openTriggers(doc) {
    return Array.prototype.slice.call(doc.querySelectorAll('[data-dk-record-more][aria-expanded="true"]'));
  }

  // One delegated listener per document runs every More menu on it.
  function installMenus(doc) {
    doc = doc || globalThis.document;
    if (!doc || typeof doc.addEventListener !== "function" || !armed || armed.has(doc)) return;
    armed.add(doc);
    doc.addEventListener("click", function (event) {
      var target = event.target;
      if (!target || typeof target.closest !== "function") return;
      var trigger = target.closest("[data-dk-record-more]");
      if (trigger) {
        var wasOpen = trigger.getAttribute("aria-expanded") === "true";
        openTriggers(doc).forEach(function (other) { closeMenu(other, false); });
        if (wasOpen || trigger.disabled) return;
        var menu = trigger.parentNode.querySelector(".dk-menu");
        if (!menu) return;
        menu.hidden = false;
        placeMenu(trigger, menu);
        trigger.setAttribute("aria-expanded", "true");
        var first = menu.querySelector(".dk-menu__item:not([disabled])");
        if (first) first.focus();
        return;
      }
      // Choosing an item closes the menu; the item's own handler still runs.
      var item = target.closest(".dk-record__more .dk-menu__item");
      if (item) openTriggers(doc).forEach(function (other) { closeMenu(other, false); });
    });
    doc.addEventListener("pointerdown", function (event) {
      var target = event.target;
      openTriggers(doc).forEach(function (trigger) {
        if (!trigger.parentNode.contains(target)) closeMenu(trigger, false);
      });
    }, true);
    doc.addEventListener("keydown", function (event) {
      var open = openTriggers(doc)[0];
      if (!open) return;
      var menu = open.parentNode.querySelector(".dk-menu");
      if (event.key === "Escape") {
        // The menu closes first; a dialog around it stays open.
        event.preventDefault();
        event.stopPropagation();
        closeMenu(open, true);
        return;
      }
      if (event.key === "Tab") { closeMenu(open, false); return; }
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return;
      var items = Array.prototype.slice.call(menu.querySelectorAll(".dk-menu__item:not([disabled])"));
      if (!items.length) return;
      event.preventDefault();
      var at = items.indexOf(doc.activeElement);
      var next = event.key === "Home" ? 0
        : event.key === "End" ? items.length - 1
        : event.key === "ArrowDown" ? (at + 1) % items.length
        : (at <= 0 ? items.length - 1 : at - 1);
      items[next].focus();
    }, true);
  }

  // Sort actions into the three slots. A destructive action never sits in
  // the button row, and a third secondary button moves into the menu.
  function arrange(options) {
    var o = options || {};
    var secondary = [];
    var more = [];
    list(o.secondary).forEach(function (action) {
      if (action.danger || secondary.length >= MAX_SECONDARY) more.push(action);
      else secondary.push(action);
    });
    list(o.more).forEach(function (action) { more.push(action); });
    var calm = more.filter(function (action) { return !action.danger; });
    var danger = more.filter(function (action) { return action.danger; });
    return { primary: o.primary || null, secondary: secondary, more: calm.concat(danger) };
  }

  function buttonMarkup(action, variant) {
    var cls = "dk-button dk-button--" + variant + (action.className ? " " + escape(action.className) : "");
    if (action.href) return '<a class="' + cls + '" href="' + escape(action.href) + '"' + attrs(action.attributes) + ">" + escape(action.label) + "</a>";
    return '<button type="button" class="' + cls + '"' + (action.disabled ? " disabled" : "") + attrs(action.attributes) + ">" + escape(action.label) + "</button>";
  }
  function itemMarkup(action) {
    var cls = "dk-menu__item" + (action.danger ? " dk-menu__item--danger" : "");
    if (action.href) return '<a class="' + cls + '" role="menuitem" href="' + escape(action.href) + '"' + attrs(action.attributes) + ">" + escape(action.label) + "</a>";
    return '<button type="button" class="' + cls + '" role="menuitem"' + (action.disabled ? " disabled" : "") + attrs(action.attributes) + ">" + escape(action.label) + "</button>";
  }

  function actionsMarkup(options) {
    var o = options || {};
    var slots = arrange(o);
    if (!slots.primary && !slots.secondary.length && !slots.more.length && !o.controlsHtml) return "";
    if (slots.more.length) installMenus(docOf(o));
    return '<div class="dk-record__actions">' + (o.controlsHtml || "") +
      (slots.primary ? buttonMarkup(slots.primary, "primary") : "") +
      slots.secondary.map(function (action) { return buttonMarkup(action, "secondary"); }).join("") +
      (slots.more.length
        ? '<div class="dk-record__more"><button type="button" class="dk-button dk-button--secondary dk-record__more-trigger" data-dk-record-more aria-haspopup="menu" aria-expanded="false" aria-label="' +
          escape(o.moreLabel || "More actions") + '" title="' + escape(o.moreLabel || "More actions") + '">' + DOTS +
          '</button><div class="dk-menu" role="menu" hidden>' + slots.more.map(itemMarkup).join("") + "</div></div>"
        : "") +
      "</div>";
  }

  function backMarkup(back) {
    if (!back) return "";
    var inner = BACK + "<span>" + escape(back.label) + "</span>";
    return back.href
      ? '<a class="dk-record__back" href="' + escape(back.href) + '"' + attrs(back.attributes) + ">" + inner + "</a>"
      : '<button type="button" class="dk-record__back"' + attrs(back.attributes) + ">" + inner + "</button>";
  }

  // status: the lifecycle state as one badge (a second only for an
  // exceptional state). facts: at most three plain values beside it.
  function stateMarkup(options) {
    var o = options || {};
    var parts = list(o.status).slice(0, 2).map(function (status) {
      var s = typeof status === "string" ? { label: status } : status;
      return '<span class="dk-badge' + (TONES[s.tone] ? " dk-badge--" + s.tone : "") + '"' + attrs(s.attributes) + ">" + escape(s.label) + "</span>";
    }).concat(list(o.facts).slice(0, 3).map(function (fact) {
      var f = typeof fact === "string" ? { text: fact } : fact;
      return '<span class="dk-record__fact' + (f.data ? " dk-record__fact--data" : "") + '"' + attrs(f.attributes) + ">" + escape(f.text) + "</span>";
    }));
    if (o.stateHtml) parts.push(o.stateHtml);
    return parts.length ? '<p class="dk-record__state">' + parts.join("") + "</p>" : "";
  }

  function headMarkup(options) {
    var o = options || {};
    var level = /^h[1-6]$/.test(o.level || "") ? o.level : "h1";
    var context = o.contextHtml || (o.context ? escape(o.context) : "");
    return '<header class="dk-record__head' + (o.className ? " " + escape(o.className) : "") + '">' +
      backMarkup(o.back) +
      '<div class="dk-record__bar"><div class="dk-record__identity">' +
      (context ? '<p class="dk-record__context">' + context + "</p>" : "") +
      (o.title != null && o.title !== "" ? "<" + level + ' class="dk-record__title"' + attrs(o.titleAttributes) + ">" + escape(o.title) + "</" + level + ">" : "") +
      stateMarkup(o) + "</div>" + actionsMarkup(o) + "</div></header>";
  }

  function nextMarkup(options) {
    var o = options || {};
    var action = o.actionHtml || (o.action ? buttonMarkup(o.action, o.action.variant || "secondary") : "");
    return '<div role="group" class="dk-next' + (o.idle ? " dk-next--idle" : "") + '" aria-label="' + escape(o.label || "Next") + '"' + attrs(o.attributes) + ">" +
      '<div class="dk-next__body"><span class="dk-next__label">' + escape(o.label || "Next") + "</span>" +
      '<p class="dk-next__text">' + escape(o.text) + "</p>" +
      (o.meta ? '<p class="dk-next__meta">' + escape(o.meta) + "</p>" : "") + (o.detailHtml || "") + "</div>" +
      (action ? '<div class="dk-next__actions">' + action + "</div>" : "") + "</div>";
  }

  // rows: [term, value]; value is text, or { html } for markup, or
  // { text, data: true } for a machine value. Empty values are dropped: a
  // facts list never shows a blank cell.
  function factsMarkup(rows, options) {
    var o = options || {};
    var body = list(rows).map(function (row) {
      var value = row[1];
      if (value == null || value === "") return "";
      var html = typeof value === "object"
        ? (value.html != null ? value.html : (value.data ? '<span class="dk-mono">' + escape(value.text) + "</span>" : escape(value.text)))
        : escape(value);
      return html ? "<dt>" + escape(row[0]) + "</dt><dd>" + html + "</dd>" : "";
    }).join("");
    return body ? '<dl class="dk-dl' + (o.className ? " " + escape(o.className) : "") + '"' + attrs(o.attributes) + ">" + body + "</dl>" : "";
  }

  function sectionMarkup(options) {
    var o = options || {};
    var level = /^h[1-6]$/.test(o.level || "") ? o.level : "h2";
    var title = "<" + level + ' class="dk-record__section-title"' + (o.titleId ? ' id="' + escape(o.titleId) + '"' : "") + ">" + escape(o.title) + "</" + level + ">";
    var head = o.meta || o.actionsHtml
      ? '<div class="dk-record__section-head">' + title +
        (o.meta ? '<span class="dk-record__section-meta">' + escape(o.meta) + "</span>" : "") + (o.actionsHtml || "") + "</div>"
      : title;
    return '<section class="dk-record__section' + (o.className ? " " + escape(o.className) : "") + '" aria-label="' + escape(o.label || o.title) + '"' +
      attrs(o.attributes) + ">" + head + (o.bodyHtml || "") + "</section>";
  }

  function disclosureMarkup(options) {
    var o = options || {};
    return '<details class="dk-disclosure' + (o.className ? " " + escape(o.className) : "") + '"' + (o.open ? " open" : "") + attrs(o.attributes) + ">" +
      "<summary>" + CHEVRON + '<span class="dk-disclosure__title">' + escape(o.title) + "</span>" +
      (o.meta ? '<span class="dk-disclosure__meta">' + escape(o.meta) + "</span>" : "") + "</summary>" +
      '<div class="dk-disclosure__body">' + (o.bodyHtml || "") + "</div></details>";
  }

  // documentHtml: the document the record is checked against (a PDF frame,
  // a scan). It takes a column beside the whole record once the record is
  // wide enough and is not shown below that; keep a button that opens it.
  function markup(options) {
    var o = options || {};
    var aside = Boolean(o.asideHtml);
    var doc = Boolean(o.documentHtml);
    var column = (o.headHtml || "") + (o.nextHtml || "") +
      '<div class="dk-record__body">' + (aside ? '<aside class="dk-record__aside">' + o.asideHtml + "</aside>" : "") +
      '<div class="dk-record__main">' + (o.mainHtml || "") + "</div></div>";
    return '<article class="dk-record' + (aside ? " dk-record--aside" : "") + (doc ? " dk-record--document" : "") +
      (o.className ? " " + escape(o.className) : "") + '"' + attrs(o.attributes) + ">" +
      (doc
        ? '<div class="dk-record__review"><div class="dk-record__column">' + column + '</div><aside class="dk-record__document" aria-label="' +
          escape(o.documentLabel || "Document") + '">' + o.documentHtml + "</aside></div>"
        : column) +
      "</article>";
  }

  // DOM twins. Built with createElement (no markup parsing), so they work in
  // any document, including a test double. Actions take `onClick`; `attrs`
  // is a plain { name: value } map. Text is set as text.
  function el(doc, tag, className, text) {
    var node = doc.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }
  function setAttrs(node, map) {
    if (!map) return node;
    Object.keys(map).forEach(function (name) {
      if (map[name] != null && map[name] !== false) node.setAttribute(name, map[name] === true ? "" : String(map[name]));
    });
    return node;
  }
  function icon(doc, markup, className) {
    var span = el(doc, "span", className);
    span.setAttribute("aria-hidden", "true");
    span.innerHTML = markup;
    return span;
  }
  function button(doc, action, className) {
    var node = el(doc, action.href ? "a" : "button", className + (action.className ? " " + action.className : ""), action.label);
    if (action.href) node.setAttribute("href", action.href);
    else { node.type = "button"; if (action.disabled) node.disabled = true; }
    if (action.title) node.title = action.title;
    setAttrs(node, action.attrs);
    if (action.onClick) node.addEventListener("click", action.onClick);
    return node;
  }

  // `controls` are nodes the app built (a state select with its label); they
  // lead the action row.
  function actions(options) {
    var o = options || {};
    var doc = docOf(o);
    var slots = arrange(o);
    var controls = list(o.controls);
    if (!slots.primary && !slots.secondary.length && !slots.more.length && !controls.length) return null;
    var row = el(doc, "div", "dk-record__actions");
    controls.forEach(function (node) { row.append(node); });
    if (slots.primary) row.append(button(doc, slots.primary, "dk-button dk-button--primary"));
    slots.secondary.forEach(function (action) { row.append(button(doc, action, "dk-button dk-button--secondary")); });
    if (slots.more.length) {
      installMenus(doc);
      var wrap = el(doc, "div", "dk-record__more");
      var trigger = el(doc, "button", "dk-button dk-button--secondary dk-record__more-trigger");
      trigger.type = "button";
      setAttrs(trigger, { "data-dk-record-more": "", "aria-haspopup": "menu", "aria-expanded": "false", "aria-label": o.moreLabel || "More actions", title: o.moreLabel || "More actions" });
      trigger.innerHTML = DOTS;
      if (o.moreDisabled) trigger.disabled = true;
      var menu = el(doc, "div", "dk-menu");
      menu.setAttribute("role", "menu");
      menu.hidden = true;
      slots.more.forEach(function (action) {
        var item = button(doc, action, "dk-menu__item" + (action.danger ? " dk-menu__item--danger" : ""));
        item.setAttribute("role", "menuitem");
        menu.append(item);
      });
      wrap.append(trigger, menu);
      row.append(wrap);
    }
    return row;
  }

  // In a dialog the dialog head carries the title: leave `title` out and the
  // record head starts at the context line.
  function head(options) {
    var o = options || {};
    var doc = docOf(o);
    var node = el(doc, "header", "dk-record__head" + (o.className ? " " + o.className : ""));
    if (o.back) {
      var back = el(doc, o.back.href ? "a" : "button", "dk-record__back");
      if (o.back.href) back.setAttribute("href", o.back.href); else back.type = "button";
      back.append(icon(doc, BACK, "dk-record__back-icon"), el(doc, "span", "", o.back.label));
      setAttrs(back, o.back.attrs);
      if (o.back.onClick) back.addEventListener("click", o.back.onClick);
      node.append(back);
    }
    var bar = el(doc, "div", "dk-record__bar");
    var identity = el(doc, "div", "dk-record__identity");
    var context = list(o.context);
    if (context.length) {
      var line = el(doc, "p", "dk-record__context");
      context.forEach(function (part) { line.append(typeof part === "string" ? doc.createTextNode(part) : part); });
      identity.append(line);
    }
    if (o.title != null && o.title !== "") {
      var title = el(doc, /^h[1-6]$/.test(o.level || "") ? o.level : "h1", "dk-record__title", o.title);
      setAttrs(title, o.titleAttrs);
      identity.append(title);
    }
    var statuses = list(o.status).slice(0, 2);
    var facts = list(o.facts).slice(0, 3);
    if (statuses.length || facts.length) {
      var state = el(doc, "p", "dk-record__state");
      statuses.forEach(function (status) {
        var st = typeof status === "string" ? { label: status } : status;
        state.append(setAttrs(el(doc, "span", "dk-badge" + (TONES[st.tone] ? " dk-badge--" + st.tone : ""), st.label), st.attrs));
      });
      facts.forEach(function (fact) {
        var f = typeof fact === "string" ? { text: fact } : fact;
        var span = setAttrs(el(doc, "span", "dk-record__fact" + (f.data ? " dk-record__fact--data" : ""), f.text), f.attrs);
        if (f.title) span.title = f.title;
        state.append(span);
      });
      identity.append(state);
    }
    bar.append(identity);
    var row = actions(o);
    if (row) bar.append(row);
    node.append(bar);
    return node;
  }

  function next(options) {
    var o = options || {};
    var doc = docOf(o);
    var node = el(doc, "div", "dk-next" + (o.idle ? " dk-next--idle" : ""));
    setAttrs(node, { role: "group", "aria-label": o.label || "Next" });
    setAttrs(node, o.attrs);
    var body = el(doc, "div", "dk-next__body");
    body.append(el(doc, "span", "dk-next__label", o.label || "Next"), el(doc, "p", "dk-next__text", o.text));
    if (o.meta) body.append(el(doc, "p", "dk-next__meta", o.meta));
    node.append(body);
    if (o.action) {
      var holder = el(doc, "div", "dk-next__actions");
      holder.append(button(doc, o.action, "dk-button dk-button--" + (o.action.variant || "secondary")));
      node.append(holder);
    }
    return node;
  }

  // rows: [term, value]; value is text or a node. Empty values are dropped.
  function facts(rows, options) {
    var o = options || {};
    var doc = docOf(o);
    var dl = el(doc, "dl", "dk-dl" + (o.className ? " " + o.className : ""));
    list(rows).forEach(function (row) {
      var value = row[1];
      if (value == null || value === "") return;
      var dd = el(doc, "dd");
      if (typeof value === "string" || typeof value === "number") dd.textContent = String(value);
      else dd.append(value);
      dl.append(el(doc, "dt", "", row[0]), dd);
    });
    return dl;
  }

  // `body` is a node (or nodes) the app built.
  function section(options) {
    var o = options || {};
    var doc = docOf(o);
    var node = el(doc, "section", "dk-record__section" + (o.className ? " " + o.className : ""));
    node.setAttribute("aria-label", o.label || o.title);
    setAttrs(node, o.attrs);
    var title = el(doc, /^h[1-6]$/.test(o.level || "") ? o.level : "h2", "dk-record__section-title", o.title);
    var trail = list(o.actions);
    if (o.meta || trail.length) {
      var headRow = el(doc, "div", "dk-record__section-head");
      headRow.append(title);
      if (o.meta) headRow.append(el(doc, "span", "dk-record__section-meta", o.meta));
      trail.forEach(function (child) { headRow.append(child); });
      node.append(headRow);
    } else node.append(title);
    list(o.body).forEach(function (child) { node.append(child); });
    return node;
  }

  function disclosure(options) {
    var o = options || {};
    var doc = docOf(o);
    var node = el(doc, "details", "dk-disclosure" + (o.className ? " " + o.className : ""));
    if (o.open) node.open = true;
    setAttrs(node, o.attrs);
    var summary = el(doc, "summary");
    var chevron = icon(doc, CHEVRON, "dk-disclosure__icon");
    summary.append(chevron, el(doc, "span", "dk-disclosure__title", o.title));
    if (o.meta) summary.append(el(doc, "span", "dk-disclosure__meta", o.meta));
    var body = el(doc, "div", "dk-disclosure__body");
    list(o.body).forEach(function (child) { body.append(child); });
    node.append(summary, body);
    if (o.onToggle) node.addEventListener("toggle", function () { o.onToggle(Boolean(node.open)); });
    return node;
  }

  // The whole record: head, next step, then aside (facts) and main (sections).
  // DOM order is head, next, aside, main: that is the phone reading order.
  function record(options) {
    var o = options || {};
    var doc = docOf(o);
    var aside = list(o.aside);
    // `document` is the Document to build in; the document shown beside the
    // record is `documentContent` (a node or nodes).
    var papers = list(o.documentContent);
    var node = el(doc, "article", "dk-record" + (aside.length ? " dk-record--aside" : "") + (papers.length ? " dk-record--document" : "") + (o.className ? " " + o.className : ""));
    setAttrs(node, o.attrs);
    var column = node;
    if (papers.length) {
      var review = el(doc, "div", "dk-record__review");
      column = el(doc, "div", "dk-record__column");
      var paper = el(doc, "aside", "dk-record__document");
      paper.setAttribute("aria-label", o.documentLabel || "Document");
      papers.forEach(function (child) { paper.append(child); });
      review.append(column, paper);
      node.append(review);
    }
    if (o.head) column.append(o.head);
    if (o.next) column.append(o.next);
    var body = el(doc, "div", "dk-record__body");
    if (aside.length) {
      var side = el(doc, "aside", "dk-record__aside");
      aside.forEach(function (child) { side.append(child); });
      body.append(side);
    }
    var main = el(doc, "div", "dk-record__main");
    list(o.main).forEach(function (child) { main.append(child); });
    body.append(main);
    column.append(body);
    return node;
  }

  globalThis.dakitRecord = {
    markup: markup,
    record: record,
    head: head,
    actions: actions,
    facts: facts,
    section: section,
    headMarkup: headMarkup,
    actionsMarkup: actionsMarkup,
    next: next,
    nextMarkup: nextMarkup,
    factsMarkup: factsMarkup,
    sectionMarkup: sectionMarkup,
    disclosure: disclosure,
    disclosureMarkup: disclosureMarkup,
    arrange: arrange,
    installMenus: installMenus,
  };
})();

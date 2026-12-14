// src/panel/dom.ts
function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  if (props.className) node.className = props.className;
  if (props.text !== void 0) node.textContent = props.text;
  for (const [name, value] of Object.entries(props.attrs ?? {})) node.setAttribute(name, value);
  for (const [name, handler] of Object.entries(props.on ?? {})) node.addEventListener(name, handler);
  for (const child of children) if (child) node.append(child);
  return node;
}
function button(text, onClick, className = "btn") {
  return el("button", { className, text, attrs: { type: "button" }, on: { click: () => onClick() } });
}
function field(label, control, hint) {
  const id = control.id || `f-${Math.random().toString(36).slice(2, 9)}`;
  control.id = id;
  return el("div", { className: "field" }, [
    el("label", { text: label, attrs: { for: id } }),
    control,
    hint ? el("p", { className: "hint", text: hint }) : null
  ]);
}
function input(type, value, attrs = {}) {
  const node = el("input", { className: "input", attrs: { type, spellcheck: "false", autocomplete: "off", ...attrs } });
  node.value = value;
  return node;
}
function select(options, value) {
  const node = el("select", { className: "input" });
  for (const option of options) {
    const item = el("option", { text: option.label, attrs: { value: option.value } });
    item.disabled = option.disabled === true;
    item.selected = option.value === value;
    node.append(item);
  }
  return node;
}
function copyText(text) {
  const area = el("textarea", { attrs: { readonly: "", "aria-hidden": "true" } });
  area.value = text;
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  area.remove();
  return ok;
}
function checkbox(label, checked) {
  const box = el("input", { attrs: { type: "checkbox" } });
  box.checked = checked;
  return { row: el("label", { className: "check" }, [box, el("span", { text: label })]), box };
}

// src/shared/protocol.ts
var COLORS = ["none", "blue", "green", "orange", "red", "purple"];

// src/panel/format.ts
function target(p) {
  return `${p.user}@${p.host}:${p.port}/${p.database}`;
}
function describeTest(t) {
  const tls = t.tls ? `${t.tls.version}` : "no TLS";
  return `Connected as ${t.user} to ${t.database} · ${t.serverVersion} · ${tls} · ${t.ms} ms`;
}
function describeError(e) {
  const parts = [e.message];
  if (e.detail) parts.push(e.detail);
  if (e.sqlstate) parts.push(`(SQLSTATE ${e.sqlstate})`);
  return parts.join(" ");
}

// src/panel/views/form.ts
var TLS_OPTIONS = [
  { value: "verify-full", label: "Verify certificate and host name (recommended)" },
  { value: "verify-ca", label: "Verify certificate only" },
  { value: "disable", label: "Disable TLS (insecure)" }
];
function profileForm(existing, ctx, actions, restored) {
  const entra = existing?.auth.kind === "entra" ? existing.auth : null;
  const name = input("text", existing?.name ?? "", { maxlength: "64", placeholder: "e.g. Local dev" });
  const host = input("text", existing?.host ?? "localhost", { maxlength: "253" });
  const port = input("number", String(existing?.port ?? 5432), { min: "1", max: "65535" });
  const database = input("text", existing?.database ?? "postgres", { maxlength: "63" });
  const user = input("text", existing?.user ?? "postgres", { maxlength: "128" });
  const userHint = el("p", { className: "hint" });
  const authKind = select(
    [
      { value: "password", label: "User name and password" },
      { value: "entra", label: "Microsoft Entra ID" }
    ],
    existing?.auth.kind ?? "password"
  );
  const password = input("password", "", { maxlength: "1024", placeholder: existing?.hasPassword ? "●●●●●●●● (saved)" : "" });
  const remember = checkbox("Remember in the OS keyring", ctx.keyringOk && (existing?.auth.kind === "password" ? existing.auth.remember : true));
  remember.box.disabled = !ctx.keyringOk;
  let forget = false;
  const forgetButton = existing?.hasPassword ? button("Forget saved password", () => {
    forget = true;
    password.placeholder = "";
    forgetButton?.remove();
  }, "btn link") : null;
  const passwordSection = el("div", { className: "group" }, [
    field("Password", password, ctx.keyringOk ? void 0 : "No OS keyring is available, so the password is asked for each time."),
    remember.row,
    forgetButton
  ]);
  const source = select(
    [
      { value: "azure-cli", label: "Azure CLI (uses your `az login`)" },
      { value: "browser", label: "Browser sign-in with Microsoft (MFA)" }
    ],
    entra?.source ?? "azure-cli"
  );
  const scope = select(
    [
      { value: "azure-flexible", label: "Azure Database for PostgreSQL" },
      { value: "cosmos", label: "Azure Cosmos DB for PostgreSQL" },
      { value: "custom", label: "Custom scope" }
    ],
    entra?.scope ?? "azure-flexible"
  );
  const customScope = input("text", entra?.customScope ?? "", { maxlength: "256", placeholder: "https://…/.default" });
  const customRow = field("Custom scope", customScope, "An https scope ending in /.default.");
  const browserNote = el("p", { className: "hint warn" });
  const entraSection = el("div", { className: "group" }, [field("Token from", source), browserNote, field("Service", scope), customRow]);
  const tlsMode = select(TLS_OPTIONS, existing?.tls.mode ?? "verify-full");
  const tlsWarning = el("p", { className: "warn small" });
  const caPem = el("textarea", { className: "input mono", attrs: { rows: "4", spellcheck: "false", placeholder: "-----BEGIN CERTIFICATE-----" } });
  caPem.value = existing?.tls.caPem ?? "";
  const readOnly = checkbox("Read-only (the server refuses writes)", existing?.readOnly ?? false);
  const production = checkbox("Production (confirm dangerous statements)", existing?.production ?? false);
  const color = select(COLORS.map((c) => ({ value: c, label: c === "none" ? "No colour" : c[0].toUpperCase() + c.slice(1) })), existing?.color ?? "none");
  const message = el("p", { className: "form-message", attrs: { role: "status" } });
  const sync = () => {
    const isEntra = authKind.value === "entra";
    passwordSection.hidden = isEntra;
    entraSection.hidden = !isEntra;
    customRow.hidden = scope.value !== "custom";
    userHint.textContent = isEntra ? "Your Entra sign-in name (e.g. name@company.com), or the Entra group name the server knows." : "";
    browserNote.textContent = isEntra && source.value === "browser" && !ctx.browserConfigured ? "Browser sign-in needs your Entra app (client) ID in PostgreSQL Studio settings first." : "";
    if (isEntra && tlsMode.value === "disable") tlsMode.value = "verify-full";
    tlsWarning.textContent = tlsMode.value === "disable" ? "Without TLS, your password and data travel in plain text. Only use this for a local server." : tlsMode.value === "verify-ca" ? "The certificate is checked, but not that it belongs to this host name." : "";
  };
  for (const control of [authKind, source, scope, tlsMode]) control.addEventListener("change", sync);
  sync();
  const authConfig = () => {
    if (authKind.value !== "entra") return { kind: "password", remember: remember.box.checked };
    const a = { kind: "entra", source: source.value, scope: scope.value };
    if (a.scope === "custom") a.customScope = customScope.value.trim();
    return a;
  };
  const draft = () => {
    const d = {
      name: name.value,
      host: host.value,
      port: Number(port.value),
      database: database.value,
      user: user.value,
      auth: authConfig(),
      tls: caPem.value.trim() ? { mode: tlsMode.value, caPem: caPem.value } : { mode: tlsMode.value },
      readOnly: readOnly.box.checked,
      production: production.box.checked,
      color: color.value
    };
    if (existing) d.id = existing.id;
    return d;
  };
  const show2 = (kind, text) => {
    message.className = `form-message ${kind}`;
    message.textContent = text;
  };
  const showError = (error) => show2("error", describeError(error));
  const busy = (on) => {
    for (const b of [saveButton, testButton]) b.disabled = on;
  };
  const testButton = button("Test connection", () => {
    busy(true);
    show2("muted", authKind.value === "entra" ? "Getting a Microsoft token and connecting…" : "Connecting…");
    const typed = authKind.value === "password" ? password.value || void 0 : void 0;
    void actions.test(draft(), typed).then((result) => {
      busy(false);
      if (result.ok) show2("ok", `✓ ${describeTest(result.data)}`);
      else if (result.error.code === "signin_required") show2("error", "Save first, then use “Sign in with Microsoft” on the connection.");
      else showError(result.error);
    });
  });
  const saveButton = button("Save", () => {
    busy(true);
    const typed = password.value;
    password.value = "";
    const pw = authKind.value === "entra" ? null : forget ? null : typed !== "" ? typed : void 0;
    void actions.save(draft(), pw).then((result) => {
      busy(false);
      if (result.ok) actions.done();
      else showError(result.error);
    });
  }, "btn primary");
  const section = el("section", { className: "form" }, [
    el("h2", { text: existing ? `Edit ${existing.name}` : "New connection" }),
    field("Name", name),
    field("Host", host, "Host name or IP address only."),
    el("div", { className: "row2" }, [field("Port", port), field("Database", database)]),
    field("User", user),
    userHint,
    field("Authentication", authKind),
    passwordSection,
    entraSection,
    field("TLS", tlsMode),
    tlsWarning,
    el("details", {}, [el("summary", { text: "Custom CA certificate (optional)" }), caPem]),
    readOnly.row,
    production.row,
    field("Colour", color),
    el("div", { className: "actions" }, [testButton, saveButton, button("Cancel", () => actions.done())]),
    message
  ]);
  const fields = [name, host, port, database, user, authKind, source, scope, customScope, tlsMode, caPem, color];
  const checks = [remember.box, readOnly.box, production.box];
  const details = section.querySelector("details");
  if (restored) {
    fields.forEach((field2, i) => {
      if (typeof restored.values?.[i] === "string") field2.value = restored.values[i];
    });
    checks.forEach((field2, i) => {
      if (typeof restored.checks?.[i] === "boolean") field2.checked = restored.checks[i];
    });
    forget = restored.forget === true;
    if (forget) {
      password.placeholder = "";
      forgetButton?.remove();
    }
    details.open = restored.caOpen === true;
    sync();
    show2("muted", "Draft restored. For security, re-enter any password you typed.");
  }
  const snapshot = () => actions.changed({ values: fields.map((field2) => field2.value), checks: checks.map((field2) => field2.checked), forget, caOpen: details.open });
  const changed = () => {
    if (section.isConnected) snapshot();
  };
  for (const field2 of [...fields, ...checks]) {
    field2.addEventListener("input", changed);
    field2.addEventListener("change", changed);
  }
  details.addEventListener("toggle", changed);
  forgetButton?.addEventListener("click", changed);
  snapshot();
  return section;
}

// src/panel/views/list.ts
function badge(text, kind = "") {
  return el("span", { className: `badge ${kind}`, text });
}
function authBadge(profile) {
  if (profile.auth.kind === "password") return badge(profile.hasPassword ? "Password saved" : "Asks for password");
  return badge(profile.auth.source === "azure-cli" ? "Entra ID · Azure CLI" : "Entra ID · Browser", "accent");
}
var signInListeners = /* @__PURE__ */ new Map();
function card(profile, actions) {
  const status = el("p", { className: "form-message", attrs: { role: "status" } });
  const ask = input("password", "", { placeholder: "Password for this test", maxlength: "1024" });
  const askRow = el("div", { className: "ask" }, [ask]);
  askRow.hidden = true;
  const signInRow = el("div", { className: "actions" });
  signInRow.hidden = true;
  const say = (kind, text) => {
    status.className = `form-message ${kind}`;
    status.textContent = text;
  };
  const runTest = () => {
    const typed = ask.value || void 0;
    ask.value = "";
    say("muted", profile.auth.kind === "entra" ? "Getting a Microsoft token and connecting…" : "Connecting…");
    void actions.test(profile.id, typed).then((result) => {
      if (result.ok) {
        askRow.hidden = true;
        signInRow.hidden = true;
        say("ok", `✓ ${describeTest(result.data)}`);
        return;
      }
      say("error", describeError(result.error));
      if (result.error.code === "password_required" || result.error.code === "auth_failed" && profile.auth.kind === "password") {
        askRow.hidden = false;
        ask.focus();
      }
      if (result.error.code === "signin_required") offerSignIn();
    });
  };
  const offerSignIn = () => {
    signInRow.hidden = false;
    signInRow.replaceChildren(
      button("Sign in with Microsoft", () => {
        say("muted", "Preparing Microsoft sign-in…");
        void actions.signIn(profile.id).then((result) => {
          if (!result.ok) {
            say("error", describeError(result.error));
            return;
          }
          const url = result.data.url;
          signInRow.replaceChildren(
            button("Open Microsoft sign-in page", () => {
              void actions.openExternal(url).then((opened) => {
                say("muted", opened ? "Finish signing in in your browser, then come back here." : "The sign-in page was not opened.");
              });
            }, "btn small primary")
          );
          say("muted", "Click to open the Microsoft sign-in page in your browser.");
        });
      }, "btn small primary")
    );
  };
  signInListeners.set(profile.id, (ok, message) => {
    if (ok) {
      signInRow.hidden = true;
      say("ok", "✓ Signed in with Microsoft. Testing the connection…");
      runTest();
    } else say("error", message ?? "Sign-in failed.");
  });
  ask.addEventListener("keydown", (event) => {
    if (event.key === "Enter") runTest();
  });
  let armed;
  const del = button("Delete", () => {
    if (armed === void 0) {
      del.textContent = "Click again to delete";
      del.classList.add("danger");
      armed = setTimeout(() => {
        armed = void 0;
        del.textContent = "Delete";
        del.classList.remove("danger");
      }, 4e3);
      return;
    }
    clearTimeout(armed);
    void actions.remove(profile.id).then((result) => {
      if (!result.ok) say("error", describeError(result.error));
    });
  }, "btn small");
  const badges = [
    profile.production ? badge("Production", "danger") : null,
    profile.readOnly ? badge("Read-only") : null,
    profile.tls.mode === "disable" ? badge("No TLS", "danger") : profile.tls.mode === "verify-ca" ? badge("TLS: CA only", "warn") : null,
    authBadge(profile)
  ];
  return el("li", { className: `card color-${profile.color}` }, [
    el("div", { className: "card-head" }, [el("strong", { text: profile.name })]),
    el("p", { className: "muted small mono", text: target(profile) }),
    el("div", { className: "badges" }, badges),
    el("div", { className: "actions" }, [
      button("Test", runTest, "btn small"),
      button("Edit", () => actions.edit(profile), "btn small"),
      del
    ]),
    askRow,
    signInRow,
    status
  ]);
}
function connectionList(profiles, actions) {
  signInListeners.clear();
  const usesBrowser = profiles.some((p) => p.auth.kind === "entra" && p.auth.source === "browser");
  const signOutNote = el("span", { className: "muted small" });
  return el("section", { className: "list" }, [
    el("div", { className: "list-head" }, [
      el("h2", { text: "Connections" }),
      el("div", { className: "actions" }, [button("Import", () => actions.import(), "btn small"), button("+ Add", () => actions.add(), "btn small primary")])
    ]),
    profiles.length ? el("ul", { className: "cards" }, profiles.map((p) => card(p, actions))) : el("p", { className: "muted", text: "No connections yet. Add one to get started." }),
    usesBrowser ? el("div", { className: "actions" }, [
      button("Sign out of Microsoft", () => {
        void actions.signOut().then((r) => {
          signOutNote.textContent = r.ok ? "Signed out. Microsoft tokens removed." : describeError(r.error);
        });
      }, "btn link"),
      signOutNote
    ]) : null
  ]);
}

// src/shared/sql.ts
function quoteIdent(name) {
  return `"${name.replace(/\u0000/g, "").replace(/"/g, '""')}"`;
}
function ident(name) {
  return /^[a-z_][a-z0-9_$]*$/.test(name) && !RESERVED.has(name) ? name : quoteIdent(name);
}
function qualified(schema, name) {
  return `${ident(schema)}.${ident(name)}`;
}
function selectTop(schema, name, limit = 100) {
  return `SELECT * FROM ${qualified(schema, name)}
LIMIT ${limit};
`;
}
var RESERVED = /* @__PURE__ */ new Set([
  "all",
  "analyse",
  "analyze",
  "and",
  "any",
  "array",
  "as",
  "asc",
  "asymmetric",
  "both",
  "case",
  "cast",
  "check",
  "collate",
  "column",
  "constraint",
  "create",
  "current_catalog",
  "current_date",
  "current_role",
  "current_time",
  "current_timestamp",
  "current_user",
  "default",
  "deferrable",
  "desc",
  "distinct",
  "do",
  "else",
  "end",
  "except",
  "false",
  "fetch",
  "for",
  "foreign",
  "from",
  "grant",
  "group",
  "having",
  "in",
  "initially",
  "intersect",
  "into",
  "lateral",
  "leading",
  "limit",
  "localtime",
  "localtimestamp",
  "not",
  "null",
  "offset",
  "on",
  "only",
  "or",
  "order",
  "placing",
  "primary",
  "references",
  "returning",
  "select",
  "session_user",
  "some",
  "symmetric",
  "system_user",
  "table",
  "then",
  "to",
  "trailing",
  "true",
  "union",
  "unique",
  "user",
  "using",
  "variadic",
  "when",
  "where",
  "window",
  "with"
]);

// src/panel/views/tree.ts
var COUNTABLE = ["table", "partitioned", "matview"];
var GLYPH = {
  server: "🖥",
  database: "🛢",
  schema: "◇",
  folder: "▤",
  table: "▦",
  view: "◫",
  matview: "◩",
  foreign: "⇄",
  function: "ƒ",
  sequence: "#",
  column: "·",
  key: "⚷",
  index: "⚡",
  constraint: "⛓"
};
function rowShell(depth, glyph, label, detail, expandable) {
  const caret = el("span", { className: "caret", text: expandable ? "▸" : "" });
  const status = el("div", { className: "node-status" });
  const head = el("div", { className: "node", attrs: { role: "treeitem", tabindex: "0" } }, [
    caret,
    el("span", { className: "glyph", text: glyph, attrs: { "aria-hidden": "true" } }),
    el("span", { className: "label", text: label }),
    detail ? el("span", { className: "detail", text: detail }) : null,
    el("span", { className: "node-actions" })
  ]);
  head.style.paddingLeft = `${4 + depth * 14}px`;
  const childrenBox = el("div", { className: "children", attrs: { role: "group" } });
  childrenBox.hidden = true;
  return { element: el("div", { className: "branch" }, [head, status, childrenBox]), childrenBox, caret, status };
}
function setStatus(row, kind, text, depth) {
  row.status.className = `node-status ${kind}`;
  row.status.textContent = text;
  row.status.style.paddingLeft = `${22 + depth * 14}px`;
}
function nodeActions(row) {
  return row.element.querySelector(".node-actions");
}
function openButton(label, row, depth, open) {
  return button(label, () => {
    setStatus(row, "muted", "Opening…", depth);
    void open().then((result) => setStatus(row, result.ok ? "" : "error", result.ok ? "" : describeError(result.error), depth));
  }, "mini");
}
function childRow(profileId, node, depth, actions) {
  const row = rowShell(depth, GLYPH[node.icon], node.label, node.detail, node.ref !== void 0);
  const bar = nodeActions(row);
  const ref = node.ref;
  if (ref && ref.kind === "relation") {
    bar.append(
      openButton("View Data", row, depth, () => actions.open(profileId, ref, "data")),
      openButton("Query Tool", row, depth, () => actions.open(profileId, ref, "query"))
    );
  } else if (ref && (ref.kind === "database" || ref.kind === "schema")) {
    bar.append(openButton("Query Tool", row, depth, () => actions.open(profileId, ref, "query")));
  }
  if (node.qualified) {
    bar.append(button("Copy name", () => copyText(node.qualified ?? ""), "mini"));
  }
  if (ref && ref.kind === "relation") {
    bar.append(button("Copy SELECT", () => copyText(selectTop(ref.schema, ref.name)), "mini"));
    if (COUNTABLE.includes(ref.relkind)) {
      bar.append(
        button("Count rows", () => {
          setStatus(row, "muted", "Counting…", depth);
          void actions.count(profileId, ref).then((result) => {
            if (!result.ok) return setStatus(row, "error", describeError(result.error), depth);
            const n = Number(result.data.count);
            setStatus(row, "muted", `${Number.isFinite(n) ? n.toLocaleString("en-US") : result.data.count} rows (exact, counted now)`, depth);
          });
        }, "mini")
      );
    }
  }
  if (ref) {
    const expander = wireExpand(row, depth, () => actions.children(profileId, ref), (n) => childRow(profileId, n, depth + 1, actions));
    if (ref.kind === "database" || ref.kind === "schema" || ref.kind === "folder" || ref.kind === "relfolder") {
      bar.append(button("Refresh", () => expander.reload(), "mini"));
    }
  }
  return row.element;
}
function wireExpand(row, depth, load2, render, before) {
  let loaded = false;
  const head = row.element.firstElementChild;
  const fill = async () => {
    if (before && !await before()) return;
    setStatus(row, "muted", "Loading…", depth);
    const result = await load2();
    if (!result.ok) {
      setStatus(row, "error", describeError(result.error), depth);
      row.childrenBox.hidden = true;
      row.caret.textContent = "▸";
      return;
    }
    setStatus(row, "", "", depth);
    const nodes = result.data.nodes.map(render);
    row.childrenBox.replaceChildren(
      ...nodes.length ? nodes : [el("div", { className: "empty", text: "Empty" })],
      ...result.data.truncated ? [el("div", { className: "empty", text: "Showing the first 2,000." })] : []
    );
    loaded = true;
  };
  const toggle = () => {
    const opening = row.childrenBox.hidden;
    row.childrenBox.hidden = !opening;
    row.caret.textContent = opening ? "▾" : "▸";
    if (opening && !loaded) void fill();
  };
  head.addEventListener("click", (event) => {
    if (event.target.closest(".node-actions")) return;
    toggle();
  });
  head.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      toggle();
    }
  });
  return {
    reload() {
      loaded = false;
      row.childrenBox.replaceChildren();
      if (!row.childrenBox.hidden) void fill();
    }
  };
}
function serverRow(profile, connected, actions) {
  const detail = `${profile.host}${profile.production ? " · production" : ""}${profile.readOnly ? " · read-only" : ""}`;
  const row = rowShell(0, GLYPH.server, profile.name, detail, true);
  row.element.classList.add(`server`, `color-${profile.color}`);
  if (connected) row.element.classList.add("connected");
  const ask = input("password", "", { placeholder: "Password", maxlength: "1024" });
  const askRow = el("div", { className: "ask" }, [ask]);
  askRow.hidden = true;
  row.element.insertBefore(askRow, row.childrenBox);
  let pending = null;
  const connect = async (password) => {
    setStatus(row, "muted", profile.auth.kind === "entra" ? "Getting a Microsoft token and connecting…" : "Connecting…", 0);
    const result = await actions.connect(profile.id, password);
    if (result.ok) {
      askRow.hidden = true;
      row.element.classList.add("connected");
      return true;
    }
    setStatus(row, "error", describeError(result.error), 0);
    if (result.error.code === "password_required" || result.error.code === "auth_failed" && profile.auth.kind === "password") {
      askRow.hidden = false;
      ask.focus();
    }
    if (result.error.code === "signin_required") {
      row.status.append(" ", button("Open Connections to sign in", () => actions.manage(), "mini"));
    }
    return false;
  };
  ask.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    const typed = ask.value;
    ask.value = "";
    void connect(typed).then((ok) => {
      pending?.(ok);
      pending = null;
    });
  });
  const expander = wireExpand(
    row,
    0,
    () => actions.children(profile.id, { kind: "server" }),
    (node) => childRow(profile.id, node, 1, actions),
    async () => {
      if (row.element.classList.contains("connected")) return true;
      const ok = await connect();
      if (ok) return true;
      if (!askRow.hidden) return new Promise((resolve) => pending = resolve);
      return false;
    }
  );
  const bar = nodeActions(row);
  bar.append(
    openButton("Query Tool", row, 0, () => actions.open(profile.id, { kind: "server" }, "query")),
    button("Refresh", () => expander.reload(), "mini"),
    button("Disconnect", () => {
      void actions.disconnect(profile.id).then(() => {
        row.element.classList.remove("connected");
        row.childrenBox.hidden = true;
        row.childrenBox.replaceChildren();
        row.caret.textContent = "▸";
        setStatus(row, "", "", 0);
      });
    }, "mini")
  );
  return row.element;
}
function objectBrowser(profiles, connected, actions) {
  return el("section", { className: "browser" }, [
    profiles.length ? el("div", { className: "tree", attrs: { role: "tree" } }, profiles.map((p) => serverRow(p, connected.includes(p.id), actions))) : el("p", { className: "muted", text: "No connections yet." }, [" ", button("Add one", () => actions.manage(), "btn link")])
  ]);
}

// src/panel/views/import.ts
var MAX_BYTES = 1024 * 1024;
var EXAMPLE = { version: 1, connections: [{ name: "Example", host: "localhost", port: 5432, database: "example", user: "example", password: "replace-me", tls: { mode: "verify-full" }, readOnly: false, production: false, color: "none" }] };
function parseImport(text, keyringOk) {
  if (new TextEncoder().encode(text).length > MAX_BYTES) throw new Error("The file is larger than 1 MiB.");
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new Error("Invalid JSON.");
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error("Expected a JSON object.");
  const input2 = doc;
  if (input2.version !== 1 || !Array.isArray(input2.connections) || input2.connections.length === 0 || input2.connections.length > 200) throw new Error("Expected version 1 and 1–200 connections.");
  return input2.connections.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return { profile: {}, invalid: "Expected a connection object." };
    const p = item;
    const password = p.password;
    const invalid = password !== void 0 && (typeof password !== "string" || password.length === 0 || password.length > 1024 || password.includes("\0")) ? "Password must contain 1–1024 characters and no NUL." : void 0;
    const profile = {
      name: p.name,
      host: p.host,
      port: p.port,
      database: p.database,
      user: p.user,
      auth: { kind: "password", remember: keyringOk && typeof password === "string" && !invalid },
      tls: p.tls === void 0 ? { mode: "verify-full" } : p.tls,
      readOnly: p.readOnly === void 0 ? false : p.readOnly,
      production: p.production === void 0 ? false : p.production,
      color: p.color === void 0 ? "none" : p.color
    };
    return { profile, ...typeof password === "string" ? { password } : {}, ...invalid ? { invalid } : {} };
  });
}
function importView(keyringOk, actions) {
  let entries = [];
  const textarea = el("textarea", { className: "input mono", attrs: { rows: "9", spellcheck: "false", autocomplete: "off", "aria-label": "Import JSON" } });
  const file = el("input", { attrs: { type: "file", accept: ".json,application/json", "aria-label": "Import JSON file" } });
  const preview = el("div");
  const message = el("p", { className: "form-message", attrs: { role: "status" } });
  const apply = button("Import connections", () => {
    void run();
  }, "btn primary");
  apply.disabled = true;
  const review = () => {
    entries = [];
    preview.replaceChildren();
    apply.disabled = true;
    try {
      entries = parseImport(textarea.value, keyringOk);
      const rows = entries.map((entry, i) => {
        const name = typeof entry.profile.name === "string" ? entry.profile.name : "(invalid name)";
        const host = typeof entry.profile.host === "string" ? entry.profile.host : "(invalid host)";
        const state = entry.invalid ?? (entry.password ? keyringOk ? "password will be saved in the OS keyring" : "password will be omitted: no OS keyring" : "no password");
        return el("li", { text: `${i + 1}. ${name} — ${host} — ${state}` });
      });
      preview.append(el("h3", { text: "Review before importing" }), el("ol", {}, rows));
      message.textContent = "Existing names are skipped. No connections are opened.";
      apply.disabled = false;
    } catch (error) {
      message.textContent = error instanceof Error ? error.message : "Could not read the import.";
    }
  };
  textarea.addEventListener("input", () => {
    entries = [];
    preview.replaceChildren();
    apply.disabled = true;
  });
  file.addEventListener("change", () => {
    const selected = file.files?.[0];
    if (!selected) return;
    if (selected.size > MAX_BYTES) {
      message.textContent = "The file is larger than 1 MiB.";
      file.value = "";
      return;
    }
    void selected.text().then((text) => {
      textarea.value = text;
      review();
    }, () => {
      message.textContent = "Could not read the file.";
    }).finally(() => {
      file.value = "";
    });
  });
  const run = async () => {
    apply.disabled = true;
    reviewButton.disabled = true;
    template.disabled = true;
    file.disabled = true;
    textarea.disabled = true;
    cancel.disabled = true;
    const results = el("ol");
    preview.replaceChildren(el("h3", { text: "Import results" }), results);
    textarea.value = "";
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      let status;
      if (entry.invalid) status = `Not imported: ${entry.invalid}`;
      else {
        try {
          const result = await actions.save(entry.profile, keyringOk ? entry.password : void 0);
          status = result.ok ? entry.password && !keyringOk ? "Imported without password: no OS keyring." : "Imported." : result.error.code === "duplicate_name" ? "Skipped: name already exists." : `Save failed: ${describeError(result.error)} Check the connection list before retrying.`;
        } catch {
          status = "Not imported: the plugin worker did not answer.";
        }
      }
      results.append(el("li", { text: `Connection ${i + 1}: ${status}` }));
      delete entry.password;
    }
    entries = [];
    message.textContent = "Finished. Delete any import file containing passwords when it is no longer needed.";
    cancel.disabled = false;
    cancel.textContent = "Done";
  };
  const reviewButton = button("Review", review);
  const template = button("Use template", () => {
    textarea.value = JSON.stringify(EXAMPLE, null, 2);
    entries = [];
    preview.replaceChildren();
    apply.disabled = true;
  });
  const cancel = button("Cancel", () => {
    textarea.value = "";
    entries = [];
    actions.done();
  });
  return el("section", { className: "form" }, [
    el("h2", { text: "Import connections" }),
    el("p", { className: "warn", text: "Import files contain plaintext passwords. Keep them private and delete them when no longer needed." }),
    field("Choose JSON file", file),
    field("Or paste JSON", textarea),
    el("div", { className: "actions" }, [template, reviewButton, apply, cancel]),
    preview,
    message
  ]);
}

// src/panel/main.ts
var root = document.getElementById("app");
var REQUEST_TIMEOUT = 6e4;
var view = "browser";
var revision = 0;
var footer = el("footer", { className: "muted small" });
var DRAFT_KEY = "connection-form-draft-v1";
var draftWrites = Promise.resolve();
function saveDraft(value) {
  draftWrites = draftWrites.catch(() => void 0).then(() => value === null ? orca.storage.delete(DRAFT_KEY) : orca.storage.set(DRAFT_KEY, value));
  void draftWrites.catch(() => {
    const message = root?.querySelector(".form-message");
    if (message) {
      message.className = "form-message error";
      message.textContent = "Draft could not be saved for recovery. Keep this panel open.";
    }
  });
}
async function safely(request) {
  try {
    return await request;
  } catch (error) {
    const code = error?.code;
    const failure = {
      code: "internal",
      message: `The plugin worker did not answer${typeof code === "string" ? ` (${code})` : ""}. Try again.`
    };
    return { ok: false, error: failure };
  }
}
async function openExternal(url) {
  if (!orca.shell) return false;
  return (await orca.shell.openExternal(url)).opened;
}
function tabs(active) {
  const tab = (id, label) => el("button", {
    className: `tab${active === id ? " selected" : ""}`,
    text: label,
    attrs: { type: "button", role: "tab", "aria-selected": String(active === id) },
    on: { click: () => void (id === "browser" ? renderBrowser() : renderList()) }
  });
  return el("nav", { className: "tabs", attrs: { role: "tablist" } }, [tab("browser", "Browser"), tab("connections", "Connections")]);
}
function show(...nodes) {
  root?.replaceChildren(el("h1", { text: "PostgreSQL Studio" }), ...nodes);
}
async function updateFooter() {
  try {
    const state = await orca.plugin.request("pg.state");
    footer.textContent = `v${state.version} · ${state.connected} open connection${state.connected === 1 ? "" : "s"}`;
    footer.title = `Open right now: ${state.browser} for the object browser, ${state.tabs} for Query Tool tabs. Idle connections close after a minute.`;
    return state;
  } catch {
    return null;
  }
}
async function load() {
  try {
    const [state, profiles, auth, connected] = await Promise.all([
      updateFooter(),
      orca.plugin.request("pg.profiles.list"),
      orca.plugin.request("pg.auth.info"),
      orca.plugin.request("pg.browser.connected")
    ]);
    return { profiles, connected, ctx: { keyringOk: state?.keyring === "os-keyring", browserConfigured: auth.browserConfigured } };
  } catch {
    return null;
  }
}
async function renderBrowser() {
  view = "browser";
  const current = ++revision;
  const data = await load();
  if (current !== revision) return;
  if (!data) {
    show(el("p", { className: "error", text: "Could not reach the plugin worker." }));
    return;
  }
  show(
    tabs("browser"),
    objectBrowser(data.profiles, data.connected, {
      connect: (id, password) => safely(orca.plugin.request("pg.browser.connect", password ? { id, password } : { id }, { timeoutMs: REQUEST_TIMEOUT })),
      disconnect: (id) => safely(orca.plugin.request("pg.browser.disconnect", { id })).finally(() => void updateFooter()),
      // Expanding or refreshing a node also re-reads the open-connection count in the footer.
      children: (id, ref) => safely(orca.plugin.request("pg.browser.children", { id, ref }, { timeoutMs: REQUEST_TIMEOUT })).finally(() => void updateFooter()),
      count: (id, ref) => safely(orca.plugin.request("pg.browser.count", { id, ref }, { timeoutMs: REQUEST_TIMEOUT })),
      open: (id, ref, mode) => safely(orca.plugin.request("pg.editor.open", { id, ref, mode })),
      manage: () => void renderList()
    }),
    footer
  );
}
async function renderList() {
  view = "connections";
  const current = ++revision;
  const data = await load();
  if (current !== revision) return;
  if (!data) {
    show(el("p", { className: "error", text: "Could not reach the plugin worker." }));
    return;
  }
  show(
    tabs("connections"),
    connectionList(data.profiles, {
      add: () => renderForm(null, data.ctx),
      import: () => renderImport(data.ctx),
      edit: (profile) => renderForm(profile, data.ctx),
      remove: (id) => safely(orca.plugin.request("pg.profiles.delete", { id })),
      test: (id, password) => safely(orca.plugin.request("pg.profiles.test", password ? { id, password } : { id }, { timeoutMs: REQUEST_TIMEOUT })),
      signIn: (id) => safely(orca.plugin.request("pg.auth.signIn", { id }, { timeoutMs: REQUEST_TIMEOUT })),
      openExternal,
      signOut: () => safely(orca.plugin.request("pg.auth.signOut"))
    }),
    footer
  );
}
function renderImport(ctx) {
  view = "import";
  ++revision;
  show(importView(ctx.keyringOk, {
    save: (profile, password) => safely(orca.plugin.request("pg.profiles.save", password === void 0 ? { profile } : { profile, password })),
    done: () => void renderList()
  }));
}
function renderForm(existing, ctx, restored) {
  view = "form";
  ++revision;
  show(
    profileForm(existing, ctx, {
      save: (profile, password) => safely(orca.plugin.request("pg.profiles.save", password === void 0 ? { profile } : { profile, password })),
      test: (draft, password) => safely(orca.plugin.request("pg.profiles.test", password ? { draft, password } : { draft }, { timeoutMs: REQUEST_TIMEOUT })),
      done: () => {
        saveDraft(null);
        void renderList();
      },
      changed: (state) => saveDraft({ id: existing?.id ?? null, state })
    }, restored)
  );
}
orca.plugin.on("pg.changed", ({ reason }) => {
  if (reason === "connections") {
    void updateFooter();
    return;
  }
  if (view === "browser") void renderBrowser();
  else if (view === "connections") void renderList();
});
orca.plugin.on("pg.signin", (event) => signInListeners.get(event.profileId)?.(event.ok, event.message));
async function start() {
  const current = ++revision;
  let draft = null;
  try {
    draft = await orca.storage.get(DRAFT_KEY);
  } catch {
  }
  if (current !== revision) return;
  if (draft && (draft.id === null || typeof draft.id === "string") && Array.isArray(draft.state?.values) && Array.isArray(draft.state?.checks)) {
    const data = await load();
    if (current !== revision) return;
    if (data) {
      const existing = draft.id === null ? null : data.profiles.find((profile) => profile.id === draft.id);
      if (existing !== void 0) {
        renderForm(existing, data.ctx, draft.state);
        return;
      }
    }
  }
  void renderBrowser();
}
void start();

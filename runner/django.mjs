// P14 A1 fix 4: a Django manage.py plan with no guessing. Static reading only (this runs in the trusted job, no repo
// code runs): manage.py -> DJANGO_SETTINGS_MODULE -> settings file(s), INSTALLED_APPS strings and the imports of
// every local module reached from them. Third-party names install ONLY from the fixed map below; any other
// non-stdlib import stays grey and the reason names it. runserver only when the settings already use sqlite (we never
// swap a configured database), and `python manage.py migrate` runs before it.

const join = (dir, f) => (dir === "." || !dir ? f : `${dir}/${f}`);
const MAX_READS = 30;

/** import name -> PyPI name. Only well-known, stable packages; a name not here is never installed. */
export const DJANGO_ALLOW = {
  django: "Django", rest_framework: "djangorestframework", rest_framework_simplejwt: "djangorestframework-simplejwt",
  corsheaders: "django-cors-headers", crispy_forms: "django-crispy-forms", crispy_bootstrap5: "crispy-bootstrap5",
  crispy_bootstrap4: "crispy-bootstrap4", django_extensions: "django-extensions", debug_toolbar: "django-debug-toolbar",
  django_filters: "django-filter", widget_tweaks: "django-widget-tweaks", whitenoise: "whitenoise",
  environ: "django-environ", decouple: "python-decouple", dotenv: "python-dotenv", PIL: "pillow",
  requests: "requests", markdown: "Markdown", bs4: "beautifulsoup4", yaml: "PyYAML", dateutil: "python-dateutil",
  pytz: "pytz", numpy: "numpy", pandas: "pandas",
};

const STDLIB = new Set(("__future__ abc argparse array ast asyncio base64 binascii bisect builtins bz2 calendar cgi cmath " +
  "codecs collections colorsys concurrent configparser contextlib contextvars copy csv ctypes dataclasses datetime decimal " +
  "difflib dis email enum errno fnmatch fractions functools gc getpass gettext glob gzip hashlib heapq hmac html http " +
  "imaplib importlib inspect io ipaddress itertools json keyword locale logging lzma math mimetypes multiprocessing numbers " +
  "operator os pathlib pickle platform pprint queue random re secrets select shlex shutil signal smtplib socket sqlite3 " +
  "ssl stat statistics string struct subprocess sys tempfile textwrap threading time timeit token tokenize traceback " +
  "types typing unicodedata unittest urllib uuid warnings weakref xml zipfile zlib zoneinfo").split(" "));

/** Python text without comments and triple-quoted strings, so imports and strings in docs are not read. */
const code = (t) => String(t).replace(/"""[\s\S]*?"""|'''[\s\S]*?'''/g, "").replace(/(^|\s)#[^\n]*/g, "$1");

/** [{mod, level, names}] for every import line; level = leading dots of a relative import, names = what
 *  `from X import a, b` takes (first line only). */
export function importsOf(text) {
  const out = [];
  for (const m of code(text).matchAll(/^[ \t]*from[ \t]+(\.*)([\w.]*)[ \t]+import[ \t]+([^\n]*)$/gm))
    out.push({ mod: m[2], level: m[1].length, names: m[3].replace(/[()\\]/g, "").split(",").map((n) => n.trim().split(/\s+/)[0]).filter((n) => /^\w+$/.test(n)) });
  for (const m of code(text).matchAll(/^[ \t]*import[ \t]+([\w.][\w., \t]*)$/gm))
    for (const part of m[1].split(",")) { const mod = part.trim().split(/\s+as\s+/)[0].trim(); if (mod) out.push({ mod, level: 0 }); }
  return out;
}

/** The dotted strings inside INSTALLED_APPS = [...] / (...) and += [...]. */
export function installedApps(text) {
  const apps = [];
  for (const m of code(text).matchAll(/\bINSTALLED_APPS\s*\+?=\s*[[(]([\s\S]*?)[\])]/g))
    for (const s of m[1].matchAll(/["']([\w.]+)["']/g)) apps.push(s[1]);
  return apps;
}

/** The database ENGINE strings in the settings text. */
export const enginesOf = (text) => [...code(text).matchAll(/["']ENGINE["']\s*:\s*["']([\w.]+)["']/g)].map((m) => m[1]);

/**
 * Plan for a folder whose manage.py imports django. `manifest` is "requirements.txt", "pyproject.toml" or null.
 * Returns {from, steps, note?} or {from, steps: [], reason} (grey).
 */
export async function djangoPlan(dir, files, read, manifest, mkStep, mkServer) {
  const from = join(dir, manifest ?? "manage.py");
  const grey = (reason) => ({ from, steps: [], reason });
  const has = (p) => files.has(join(dir, p));
  const isPkg = (p) => [...files].some((f) => f.startsWith(`${join(dir, p)}/`));
  const manage = (await read(join(dir, "manage.py"))) ?? "";
  const sm = /DJANGO_SETTINGS_MODULE["']\s*,\s*["']([\w.]+)["']/.exec(manage);
  if (!sm) return grey("manage.py names no DJANGO_SETTINGS_MODULE we can read; we did not guess the settings");
  // dotted module -> file path in the folder (module.py or module/__init__.py), or null
  const fileOf = (mod) => { const p = mod.split(".").join("/"); return has(`${p}.py`) ? `${p}.py` : has(`${p}/__init__.py`) ? `${p}/__init__.py` : null; };
  const settingsFile = fileOf(sm[1]);
  if (!settingsFile) return grey(`settings module ${sm[1]} is not in the repo; we did not guess it`);

  const queue = [{ path: "manage.py", text: manage }, { path: settingsFile }];
  const seen = new Set(["manage.py"]);
  const third = new Map(); // top-level import name -> file where we saw it
  const engines = [];
  let reads = 1;
  const local = (top) => has(`${top}.py`) || isPkg(top);
  const note3 = (top, where) => { if (!STDLIB.has(top) && !local(top) && !third.has(top)) third.set(top, where); };
  const follow = (mod) => { const f = fileOf(mod); if (f && !seen.has(f)) queue.push({ path: f }); };
  while (queue.length) {
    const item = queue.shift();
    if (item.text == null) {
      if (seen.has(item.path) || reads >= MAX_READS) continue;
      seen.add(item.path); reads++;
      item.text = await read(join(dir, item.path));
      if (item.text == null) continue;
    }
    const t = String(item.text).slice(0, 100000);
    const pkg = item.path.endsWith("/__init__.py") ? item.path.slice(0, -12).split("/") : item.path.split("/").slice(0, -1);
    for (const { mod, level, names } of importsOf(t)) {
      if (level > 0) {
        if (level - 1 > pkg.length) continue;
        const target = [...pkg.slice(0, pkg.length - (level - 1)), ...(mod ? mod.split(".") : [])];
        if (target.length) follow(target.join("."));
        for (const n of names ?? []) follow([...target, n].join(".")); // from . import views -> views.py
        continue;
      }
      const top = mod.split(".")[0];
      if (local(top)) follow(mod); else note3(top, item.path);
    }
    if (item.path === settingsFile || item.path.startsWith(`${settingsFile.split("/")[0]}/`)) engines.push(...enginesOf(t));
    for (const app of installedApps(t)) {
      const top = app.split(".")[0];
      if (local(top)) {
        follow(top);
        for (const sub of ["models", "views", "urls", "apps", "admin", "forms"]) follow(`${top}.${sub}`);
      } else note3(top, `${item.path} INSTALLED_APPS`);
    }
    const urlconf = /\bROOT_URLCONF\s*=\s*["']([\w.]+)["']/.exec(t);
    if (urlconf) follow(urlconf[1]);
  }

  const other = engines.filter((e) => e !== "django.db.backends.sqlite3");
  if (other.length) return grey(`settings use ${other[0]}; we never swap a configured database for sqlite`);
  if (!engines.length) return grey("settings name no sqlite database we can read; runserver runs only on sqlite settings");

  let install;
  let note;
  if (manifest) install = manifest === "requirements.txt" ? "pip install -r requirements.txt" : "pip install .";
  else {
    const unknown = [...third.keys()].filter((n) => !(n in DJANGO_ALLOW));
    if (unknown.length)
      return grey(`no dependency list and ${unknown[0]} (imported in ${third.get(unknown[0])}) is not on our fixed list; we never pip-install a guessed name`);
    const pkgs = [...new Set(["Django", ...[...third.keys()].map((n) => DJANGO_ALLOW[n])])];
    install = `pip install ${pkgs.join(" ")}`;
    note = `no dependency list; we inferred ${pkgs.join(", ")} from imports, latest versions, nothing pinned`;
  }
  const what = manifest ?? "the inferred packages";
  const plan = { from, steps: [
    mkStep(`Create a Python venv and install ${what}`, `python3 -m venv .venv\nsource .venv/bin/activate\n${install}`, dir),
    mkStep("Create the sqlite tables (manage.py migrate)", "python manage.py migrate", dir),
    mkServer("Run the Django manage.py runserver", "python manage.py runserver 127.0.0.1:8000", dir, 8000),
  ] };
  if (note) plan.note = note;
  return plan;
}

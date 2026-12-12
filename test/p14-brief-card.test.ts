// P14 judge brief on the card: worker sanitizing, outcome gating and text-only rendering (synthetic fixtures).
import { test } from "node:test";
import assert from "node:assert/strict";
import { sanitizeBrief } from "../src/validate.ts";
import { publicCard } from "../src/public.ts";

const EVIL = `<img src=x onerror=alert(1)>`;
const BRIEF = {
  needs: [{ text: "database: PostgreSQL", source: "docker-compose.yml" }, { text: "no source given" }, { text: EVIL, source: EVIL }],
  tried: [{ text: "ran 1 of 2 planned steps", source: "run log" }],
  code: [{ text: "size: 12 files", source: "git tree at abcdef1" }],
  run: [{ text: `npm run dev ${EVIL}`, source: "README.md line 7" }],
};
const repo = { url: "https://github.com/o/r", owner: "o", name: "r", sha: "a".repeat(40) };
const server = (http_status: number) => ({ index: 0, kind: "server", command: "npm start", status: "passed", exit_code: 0, http_status, ready_url: "http://localhost:3000" });
const base = { job_id: "j1", state_version: 3, repo, updated_at: "2026-12-12T00:00:00Z", judge_brief: BRIEF };

test("sanitizeBrief drops items without a source and returns null when nothing is left", () => {
  const b = sanitizeBrief(BRIEF)!;
  assert.equal(b.needs.length, 2);
  assert.ok(b.needs.every((n) => n.source));
  assert.equal(sanitizeBrief({ needs: [{ text: "x" }], tried: [], code: [], run: [] }), null);
  assert.equal(sanitizeBrief("not an object"), null);
  assert.equal(sanitizeBrief({ run: Array.from({ length: 9 }, (_, i) => ({ text: `npm i ${i}`, source: "package.json" })) })!.run.length, 3);
});

test("publicCard shows the brief on grey outcomes and hides it on started / steps_passed", () => {
  const grey = publicCard({ ...base, status: "passed", steps: [server(500)] } as any) as any;
  assert.equal(grey.outcome, "not_verified");
  assert.equal(grey.judge_brief.needs[0].text, "database: PostgreSQL");
  const nq = publicCard({ ...base, status: "no_quickstart", steps: [] } as any) as any;
  assert.equal(nq.outcome, "no_quickstart");
  assert.ok(nq.judge_brief.tried.length === 1);
  const started = publicCard({ ...base, status: "passed", steps: [server(200)] } as any) as any;
  assert.equal(started.outcome, "started");
  assert.equal(started.judge_brief, null);
  const steps = publicCard({ ...base, status: "passed", steps: [{ index: 0, kind: "command", command: "npm install", status: "passed", exit_code: 0 }] } as any) as any;
  assert.equal(steps.outcome, "steps_passed");
  assert.equal(steps.judge_brief, null);
  assert.equal((publicCard({ ...base, judge_brief: undefined, status: "no_quickstart", steps: [] } as any) as any).judge_brief, null);
});

class FakeNode {
  tag: string; kids: FakeNode[] = []; attrs: Record<string, string> = {}; text = ""; className = ""; value = "";
  static made: FakeNode[] = [];
  constructor(tag: string) { this.tag = tag; FakeNode.made.push(this); }
  set innerHTML(_v: string) { throw new Error("innerHTML used"); }
  set outerHTML(_v: string) { throw new Error("outerHTML used"); }
  insertAdjacentHTML() { throw new Error("insertAdjacentHTML used"); }
  set textContent(v: string) { this.kids = []; this.text = String(v); }
  get children(): FakeNode[] { return this.kids; }
  get textContent(): string { return this.text + this.kids.map((k) => k.textContent).join(""); }
  setAttribute(k: string, v: string) { this.attrs[k] = String(v); }
  append(...k: FakeNode[]) { this.kids.push(...k); }
  replaceChildren(...k: FakeNode[]) { this.kids = k; }
  addEventListener() {}
  remove() {}
  querySelector() { return null; }
}

test("card.js renders the judge brief as text only: a hostile <img onerror> stays literal", async () => {
  const app = new FakeNode("div");
  const g = globalThis as any;
  const saved = { document: g.document, Node: g.Node, matchMedia: g.matchMedia, fetch: g.fetch, location: g.location };
  g.Node = FakeNode;
  g.document = { getElementById: () => app, createElement: (t: string) => new FakeNode(t),
    createTextNode: (t: string) => { const n = new FakeNode("#text"); n.text = String(t); return n; }, title: "" };
  g.matchMedia = () => ({ matches: true });
  Object.defineProperty(g, "location", { value: { pathname: "/c/abcd1234", href: "https://x/c/abcd1234" }, configurable: true });
  const card = publicCard({ ...base, job_id: "abcd1234", status: "passed", steps: [server(500)] } as any);
  g.fetch = async () => ({ ok: true, status: 200, json: async () => card });
  try {
    await import(`../web/assets/card.js?brief=${Date.now()}`);
    for (let i = 0; i < 100 && !app.kids.length; i++) await new Promise((r) => setTimeout(r, 5));
    const text = app.textContent;
    assert.match(text, /Judge brief/);
    assert.match(text, /Needs/);
    assert.match(text, /To run it yourself:/);
    assert.match(text, /database: PostgreSQL \(source: docker-compose\.yml\)/);
    assert.ok(text.includes(`${EVIL} (source: ${EVIL})`), "hostile brief text is shown literally");
    assert.ok(!text.includes("no source given"), "unsourced fact is not shown");
    assert.equal(FakeNode.made.filter((n) => n.tag === "img").length, 0, "no img element was created");
    assert.ok(FakeNode.made.every((n) => !("onerror" in n.attrs)), "no event-handler attribute");
  } finally {
    Object.assign(g, { document: saved.document, Node: saved.Node, matchMedia: saved.matchMedia, fetch: saved.fetch });
    Object.defineProperty(g, "location", { value: saved.location, configurable: true });
  }
});

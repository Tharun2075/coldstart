// Runner-internal values never reach a public page (ArgosX low, 2026-12-11): the Docker daemon socket
// and loopback URLs on the throwaway runner say nothing to a reader and map our machine. The probe
// line keeps its evidence (HTTP code, port, path) but names the address as "the runner's loopback".
const LOOP = String.raw`(?:https?|wss?):\/\/(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)(?::(\d{1,5}))?(\/[^\s,;)'"<>]*)?`;
const where = (port?: string, path?: string) =>
  `the runner's loopback${port || (path && path !== "/") ? ` (${[port ? `port ${port}` : "", path && path !== "/" ? `path ${path}` : ""].filter(Boolean).join(", ")})` : ""}`;

export function scrubRunner(s: string): string {
  return s
    .replace(/(?:unix:\/\/)?\/(?:var\/)?run\/docker\.sock\b/g, "the runner's Docker socket")
    .replace(new RegExp(String.raw`\bat ${LOOP}`, "g"), (_m, port, path) => `on ${where(port, path)}`)
    .replace(new RegExp(LOOP, "g"), (_m, port, path) => where(port, path));
}


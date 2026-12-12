import { test } from "node:test";
import assert from "node:assert/strict";
import { stripPrompt, validateSteps } from "../runner/lib.mjs";
import { ruleBased } from "../runner/extract.mjs";

test("P19: shell prompts and labels are stripped, the command kept", () => {
  const cases = [
    ["$ npm install", "npm install"],
    ["PS C:\\Users\\me\\app> py -3.11 -m venv venv", "py -3.11 -m venv venv"],
    ["PS> pip install -r requirements.txt", "pip install -r requirements.txt"],
    ["C:\\projects\\app> npm start", "npm start"],
    ["(venv) $ python app.py", "python app.py"],
    ["(.venv) PS D:\\x> python main.py", "python main.py"],
    ["user@host:~/app$ npm run dev", "npm run dev"],
    ["% yarn dev", "yarn dev"],
    ["Terminal 1: cd server && npm start", "cd server && npm start"],
    ["Backend: uvicorn main:app --reload", "uvicorn main:app --reload"],
  ];
  for (const [i, o] of cases) assert.equal(stripPrompt(i), o, i);
});

test("P19: real commands are never changed by the prompt strip", () => {
  for (const c of ["npm install", "echo $HOME > out.txt", "python -c 'print(1)'", "export PORT=3000", "a: b", "http://x:3000/ is the url",
    "docker run -p 8080:80 img", "npm run dev -- --port 5173"]) assert.equal(stripPrompt(c), c, c);
});

test("P19: validateSteps strips a prompt the model kept, per line", () => {
  const { steps } = validateSteps([{ title: "i", command: "$ npm install\n$ npm run build", cwd: "." }]);
  assert.equal(steps[0].command, "npm install\nnpm run build");
});

test("P19: rule-based extraction reads powershell/cmd fences and strips their prompts", () => {
  const md = "# App\n## Setup\n```powershell\nPS C:\\app> py -3.11 -m venv venv\nPS C:\\app> pip install -r requirements.txt\n```\n";
  assert.deepEqual(ruleBased(md, "app").map((s) => s.command), ["py -3.11 -m venv venv", "pip install -r requirements.txt"]);
});

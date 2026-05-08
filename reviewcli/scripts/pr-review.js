#!/usr/bin/env node
const { spawnSync } = require("child_process");

function parseArgs() {
  const args = process.argv.slice(2);
  const flags = { pr: null, dryRun: false };

  for (const arg of args) {
    if (arg.startsWith("--pr=")) {
      flags.pr = arg.split("=", 2)[1];
    } else if (arg === "--dry-run") {
      flags.dryRun = true;
    }
  }

  return flags;
}

function runEslint() {
  const result = spawnSync(
    "npx",
    ["eslint", "app", "next.config.ts", "--ext", ".js,.jsx,.ts,.tsx", "-f", "json"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );

  if (result.error) {
    throw result.error;
  }

  const rawOutput = result.stdout || result.stderr || "";
  if (!rawOutput.trim()) {
    return [];
  }

  try {
    return JSON.parse(rawOutput);
  } catch (error) {
    console.error("Failed to parse ESLint output:", rawOutput);
    throw error;
  }
}

function createSummary(results) {
  const errors = results.flatMap((file) =>
    file.messages
      .filter((m) => m.severity === 2)
      .map((m) => ({ ...m, filePath: file.filePath }))
  );
  const warnings = results.flatMap((file) =>
    file.messages
      .filter((m) => m.severity === 1)
      .map((m) => ({ ...m, filePath: file.filePath }))
  );

  const summaryLines = [
    "## Automated PR Review Results",
    `- Files checked: ${results.length}`,
    `- Errors: ${errors.length}`,
    `- Warnings: ${warnings.length}`,
    "",
  ];

  if (errors.length > 0) {
    summaryLines.push("### Top ESLint Errors");
    summaryLines.push(
      ...errors.slice(0, 5).map((err) => `- ${err.ruleId || "<unknown>"} in ${err.filePath || "unknown file"}:${err.line}:${err.column} — ${err.message}`)
    );
  }

  if (warnings.length > 0) {
    summaryLines.push("### Top ESLint Warnings");
    summaryLines.push(
      ...warnings.slice(0, 5).map((warn) => `- ${warn.ruleId || "<unknown>"} in ${warn.filePath || "unknown file"}:${warn.line}:${warn.column} — ${warn.message}`)
    );
  }

  if (errors.length === 0 && warnings.length === 0) {
    summaryLines.push("No ESLint issues found. ✅");
  }

  return summaryLines.join("\n");
}

function normalizeRepoSlug() {
  const repo = process.env.GITHUB_REPOSITORY;
  if (repo) {
    return repo;
  }

  const output = spawnSync("git", ["config", "--get", "remote.origin.url"], { encoding: "utf8" });
  const remote = output.stdout.trim();
  if (remote.includes("github.com")) {
    const cleaned = remote.replace(/^(git@|https:\/\/)/, "").replace(/\.git$/, "");
    const pathPart = cleaned.split(":").pop().replace(/^github.com\//, "");
    return pathPart;
  }

  return null;
}

function detectPrNumber(cliPr) {
  if (cliPr) {
    return cliPr;
  }

  if (process.env.PR_NUMBER) {
    return process.env.PR_NUMBER;
  }

  const ref = process.env.GITHUB_REF || "";
  const match = ref.match(/^refs\/pull\/(\d+)\//);
  if (match) {
    return match[1];
  }

  return null;
}

function buildInlineComments(results) {
  const flat = [];

  for (const file of results) {
    const filePath = file.filePath || "unknown";
    for (const message of file.messages) {
      flat.push({
        path: filePath.replace(process.cwd() + "/", ""),
        line: message.line || 1,
        severity: message.severity,
        ruleId: message.ruleId,
        text: message.message,
      });
    }
  }

  return flat.slice(0, 15);
}

async function postIssueComment(repoSlug, issueNumber, body, token) {
  const response = await fetch(`https://api.github.com/repos/${repoSlug}/issues/${issueNumber}/comments`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/vnd.github+json",
    },
    body: JSON.stringify({ body }),
  });

  if (!response.ok) {
    throw new Error(`GitHub issue comment failed: ${response.status} ${response.statusText}`);
  }

  return response.json();
}

async function postPullRequestComment(repoSlug, pullNumber, path, line, body, token) {
  const payload = {
    body,
    path,
    line,
    side: "RIGHT",
  };

  if (process.env.GITHUB_SHA) {
    payload.commit_id = process.env.GITHUB_SHA;
  }

  const response = await fetch(`https://api.github.com/repos/${repoSlug}/pulls/${pullNumber}/comments`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/vnd.github+json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`GitHub PR comment failed: ${response.status} ${response.statusText} ${errorText}`);
  }

  return response.json();
}

async function getOpenAISummary(results) {
  if (!process.env.OPENAI_API_KEY) {
    return null;
  }

  const openaiModule = await import("openai");
  const OpenAI = openaiModule.default || openaiModule.OpenAI || openaiModule;
  const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

  const prompt = [
    "You are an AI code reviewer. Summarize the following ESLint findings for a pull request.",
    "Provide a short summary and a concise bullet list of the main issues. Do not invent extra problems.",
    "Output should be in markdown.",
    "", 
    "Findings:",
    ...results.flatMap((file) =>
      file.messages.map((message) => {
        return `- ${file.filePath}:${message.line}:${message.column} [${message.ruleId || "no-rule"}] ${message.message}`;
      })
    ),
  ].join("\n");

  const response = await client.responses.create({
    model: "gpt-4o-mini",
    input: prompt,
    max_output_tokens: 500,
  });

  const text = response.output?.[0]?.content?.[0]?.text || response.output_text || "";
  return text.trim();
}

async function main() {
  const { pr: cliPr, dryRun } = parseArgs();
  console.log("Running ESLint review...");

  const results = runEslint();
  const summary = createSummary(results);
  const hasProblems = results.some((file) => file.messages.length > 0);

  console.log(summary);

  const repoSlug = normalizeRepoSlug();
  const pullNumber = detectPrNumber(cliPr);
  const ghToken = process.env.GITHUB_TOKEN;

  if (repoSlug && pullNumber && ghToken) {
    console.log(`Detected repo=${repoSlug} pull=${pullNumber}`);
    if (!dryRun) {
      await postIssueComment(repoSlug, pullNumber, summary, ghToken);
      const comments = buildInlineComments(results);
      for (const item of comments) {
        await postPullRequestComment(
          repoSlug,
          pullNumber,
          item.path,
          item.line,
          `ESLint ${item.severity === 2 ? "error" : "warning"}: ${item.text} (${item.ruleId || "unknown-rule"})`,
          ghToken
        );
      }
      console.log("Posted PR comments for ESLint findings.");
    } else {
      console.log("Dry run enabled: skipping GitHub comments.");
    }
  } else {
    console.log("Skipping GitHub PR comments because repo slug, PR number, or GITHUB_TOKEN is missing.");
  }

  if (process.env.OPENAI_API_KEY && hasProblems) {
    try {
      const aiSummary = await getOpenAISummary(results);
      if (aiSummary) {
        console.log("\nAI-generated review summaries:\n");
        console.log(aiSummary);
      }
    } catch (error) {
      console.warn("OpenAI summary failed:", error.message || error);
    }
  }

  if (hasProblems) {
    process.exit(1);
  }
}

main().catch((error) => {
  console.error("Review CLI failed:", error);
  process.exit(2);
});

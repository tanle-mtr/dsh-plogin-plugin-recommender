/**
 * 插件分类器（2026-12 升级，走 GitHub Copilot 免费额度，无需外部 API Key）：
 * 1. 人工核定覆盖（MANUAL_CATEGORY_OVERRIDES）：最高优先级，永不改动。
 * 2. 增量缓存复用：categorized.json 中已有非 Other 分类的条目直接沿用（只刷新 stars 等元数据），
 *    不再每小时全量重分，避免浪费 Copilot 额度。设 FORCE_AI_REFRESH=true 可强制全量重分。
 * 3. 未分类/新增条目优先用 GitHub Copilot CLI（凭 COPILOT_GITHUB_TOKEN / COPILOT_PAT）。
 * 4. 兜底保护：AI 不可用或个别批次失败时，仅对未解决条目改用本地关键词规则分类
 *   （绝不把已有好分类洗成 Other），并在 GitHub Actions 日志打印 ::warning 注解提醒，不再静默装绿。
 */

const fs = require("fs");
const { spawnSync } = require("child_process");

const CHUNK_SIZE = 25; // 每批 25 个插件：减少请求次数，节省 Copilot 月度额度
const FORCE_AI = process.env.FORCE_AI_REFRESH === "true";
const COPILOT_TOKEN = (process.env.COPILOT_GITHUB_TOKEN || process.env.COPILOT_PAT || "").trim();
const COPILOT_MODEL = (process.env.COPILOT_MODEL || "").trim(); // 留空用 CLI 默认（auto），兼容 Copilot Free 仅自动模型选择

const CATEGORIES = [
  "Coding Agents & Harness Tools",
  "UI & Desktop Extensions",
  "Memory & Knowledge (RAG)",
  "Agent Skills & Workflows",
  "MCP Servers & Tools",
  "Visual & Design",
  "Browser & Web Automation",
  "Communication & Social",
  "Utilities & Infrastructure",
  "Themes & Skins",
  "Research & Analysis",
  "Other",
];

// 人工核定的分类与推荐语覆盖：不受自动分类波动影响
const MANUAL_CATEGORY_OVERRIDES = {
  "hxlog/dsh-mcp-tools": {
    category: "MCP Servers & Tools",
    recommendation: "MCP server manager with per-tool toggles",
    recommendation_zh: "MCP 服务器管理与逐工具开关",
  },
};

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 本地关键词规则兜底：零成本、永不失败，按 name / topics / desc 命中权重打分 */
function ruleCategorize(repo) {
  const name = String(repo.name || "").toLowerCase();
  const topics = (repo.topics || []).join(" ").toLowerCase();
  const desc = String(repo.desc || "").toLowerCase();

  const rules = [
    ["MCP Servers & Tools", [
      [/mcp-server|mcp server|model context protocol|model-context-protocol/, 5],
      [/mcp[-_ ]client|mcp[-_ ]manager|mcp[-_ ]tools|\bmcp\b/, 3],
    ]],
    ["Themes & Skins", [
      [/theme|themes|skin|skins|wallpaper|壁纸|主题|皮肤|color-scheme|appearance/, 6],
    ]],
    ["Browser & Web Automation", [
      [/playwright|puppeteer|selenium|browser[-_ ]automation|chrome[-_ ]extension|webdriver|网页自动化|浏览器插件|爬虫/, 6],
      [/browser|scrape|crawl/, 2],
    ]],
    ["Communication & Social", [
      [/telegram|discord|wechat|weixin|slack|whatsapp|feishu|dingtalk|lark|twitter|reddit|social[-_ ]media|qq[-_ ]bot|微信|社交|社群/, 6],
      [/email|mail-bot/, 1.5],
    ]],
    ["Memory & Knowledge (RAG)", [
      [/knowledge[-_ ]base|knowledge base|\brag\b|vector[-_ ]?db|vectorstore|embedding|embeddings|obsidian|notion|knowledge-graph|知识库|记忆库/, 6],
      [/\bmemory\b|qdrant|chroma|milvus|long-term memory/, 3],
    ]],
    ["Visual & Design", [
      [/text-to-image|image[-_ ]gen|image generation|text-to-video|video[-_ ]gen|\bsvg\b|\bcanvas\b|poster|figma|\bppt\b|slides|diagram|ui[-_ ]design|图片生成|海报|绘图|图像/, 5],
      [/\bimage\b|\bimages\b|\bphoto\b|design|\bdraw\b|animation|webgl/, 2.5],
    ]],
    ["Agent Skills & Workflows", [
      [/agent[-_ ]?skills|\bskills?\b|claude[-_ ]skill|skill[-_ ]md|workflow|workflows|playbook|工作流|技能|提示词|prompt[-_ ]library/, 4.5],
      [/prompts|automation|automate/, 1.5],
    ]],
    ["UI & Desktop Extensions", [
      [/desktop[-_ ]app|tauri|electron|system[-_ ]tray|tray[-_ ]icon|vscode[-_ ]extension|sidebar|statusbar|\bgui\b|桌面应用|桌面端|托盘/, 5],
      [/\bdashboard\b|\bpanel\b|\bui\b|webui|web[-_ ]ui|interface|launcher/, 2],
    ]],
    ["Coding Agents & Harness Tools", [
      [/deepseek[-_ ]harness|coding[-_ ]agent|harness[-_ ]plugin|code[-_ ]review|refactor|linter|debugger|code[-_ ]gen|cli[-_ ]agent|编程助手|代码审查/, 4.5],
      [/harness|\bdsh\b|code-agent|codex|claude[-_ ]code/, 2],
    ]],
    ["Research & Analysis", [
      [/web[-_ ]search|search[-_ ]engine|deep[-_ ]research|\bosint\b|\bresearch\b|arxiv|papers|stock|crypto|finance|data[-_ ]analysis|搜索|调研|研报|金融|数据分析/, 4],
      [/analysis|search|dataset|scraping|insights|benchmark/, 2],
    ]],
    ["Utilities & Infrastructure", [
      [/docker|kubernetes|ci[-_ ]cd|deployment|devops|reverse[-_ ]proxy|\bproxy\b|\bssh\b|\bftp\b|backup|file[-_ ]sync|self[-_ ]hosted|系统工具|运维|部署|定时任务/, 4],
      [/utility|utils|infrastructure|\bcli\b|install|manager|security|\bapi\b|server/, 1.5],
    ]],
  ];

  let best = "Other";
  let bestScore = 1.5;
  for (const [category, patterns] of rules) {
    let score = 0;
    for (const [re, w] of patterns) {
      if (re.test(name)) score += w * 2;
      if (re.test(topics)) score += w * 1.5;
      if (re.test(desc)) score += w;
    }
    if (score > bestScore) {
      bestScore = score;
      best = category;
    }
  }

  const zhMap = {
    "MCP Servers & Tools": "MCP 工具/服务扩展",
    "Themes & Skins": "主题与外观美化",
    "Browser & Web Automation": "浏览器与网页自动化",
    "Communication & Social": "社交通讯集成",
    "Memory & Knowledge (RAG)": "记忆与知识库增强",
    "Visual & Design": "视觉与内容设计",
    "Agent Skills & Workflows": "Agent 技能与工作流",
    "UI & Desktop Extensions": "界面与桌面交互扩展",
    "Coding Agents & Harness Tools": "编程与 Harness 工具",
    "Research & Analysis": "搜索调研与数据分析",
    "Utilities & Infrastructure": "实用工具与基础设施",
    Other: "通用插件",
  };
  const cleanDesc = String(repo.desc || "").replace(/\s+/g, " ").trim();
  return {
    category: best,
    recommendation: cleanDesc ? cleanDesc.slice(0, 60) : zhMap[best],
    recommendation_zh: zhMap[best],
  };
}

/** 调 GitHub Copilot CLI 跑一批分类（用参数数组传参，不经过 shell，避免描述中的引号/命令符号造成注入） */
function callCopilotOnce(prompt) {
  const args = ["-p", prompt, "-s", "--no-ask-user"];
  if (COPILOT_MODEL) args.push("--model", COPILOT_MODEL);

  const r = spawnSync("copilot", args, {
    encoding: "utf8",
    timeout: 240000,
    maxBuffer: 32 * 1024 * 1024,
    env: {
      ...process.env,
      COPILOT_GITHUB_TOKEN: COPILOT_TOKEN,
      NO_COLOR: "1",
      FORCE_COLOR: "0",
    },
  });

  if (r.error) throw new Error("spawn copilot error: " + r.error.message);
  const cleanOut = String(r.stdout || "").replace(/\x1b\[[0-9;]*m/g, "");
  if (r.status !== 0) {
    const detail = (String(r.stderr || "").trim() || cleanOut.trim()).slice(-400);
    throw new Error(`copilot exited with code ${r.status}: ${detail}`);
  }
  return cleanOut;
}

function extractJsonArray(text) {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = fence ? [fence[1], text] : [text];
  for (const c of candidates) {
    const start = c.indexOf("[");
    const end = c.lastIndexOf("]");
    if (start !== -1 && end > start) {
      try {
        const parsed = JSON.parse(c.slice(start, end + 1));
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      } catch (_) {}
    }
  }
  return null;
}

const SYSTEM_PROMPT = `You are an expert plugin curator for the DeepSeek Harness (DSH) ecosystem. Assign each plugin to exactly ONE category from this list:
${CATEGORIES.map((c) => `- ${c}`).join("\n")}

Rules:
- Return ONLY a raw valid JSON array. Do NOT wrap in markdown code fences. Do NOT add any text before or after.
- Every input plugin must appear exactly once in the output array.
- Keep "name" identical to the input's full/repo/name string.
- JSON item shape:
  {"name":"owner/repo","category":"Category Name","recommendation":"Why this plugin is good (English, max 50 chars)","recommendation_zh":"推荐原因（中文，最多30字）","tags":["tag1","tag2"]}`;

async function classifyWithCopilot(reposToClassify) {
  const chunks = [];
  for (let i = 0; i < reposToClassify.length; i += CHUNK_SIZE) {
    chunks.push(reposToClassify.slice(i, i + CHUNK_SIZE));
  }

  const resultByName = new Map();
  const aiSolvedNames = new Set();
  let failedChunks = 0;

  for (let ci = 0; ci < chunks.length; ci++) {
    const chunk = chunks[ci];
    console.log(`Processing chunk ${ci + 1}/${chunks.length} (${chunk.length} plugins) via Copilot CLI...`);

    const repoList = chunk
      .map(
        (r, idx) =>
          `${idx + 1}. "${r.name}" | lang:${r.lang} | topics:[${(r.topics || []).slice(0, 12).join(",")}] | desc:"${String(r.desc || "").substring(0, 160).replace(/"/g, "'")}"`
      )
      .join("\n");
    const prompt = `${SYSTEM_PROMPT}\n\nCategorize these ${chunk.length} plugins now:\n${repoList}`;

    let parsed = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const out = callCopilotOnce(prompt);
        parsed = extractJsonArray(out);
        if (parsed) break;
        console.warn(`  Attempt ${attempt}: response had no parseable JSON array (len=${out.length}).`);
      } catch (e) {
        console.warn(`  Attempt ${attempt} failed: ${e.message}`);
      }
      if (attempt === 1) sleepSync(5000);
    }

    if (!parsed) {
      failedChunks++;
      console.log(`::warning::Copilot chunk ${ci + 1} failed after 2 attempts; rule fallback applied only to these ${chunk.length} plugins.`);
    } else {
      const byLower = new Map(chunk.map((r) => [r.name.toLowerCase(), r]));
      const assigned = new Map();
      const usedTargets = new Set();
      const usedItems = new Set();

      for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        const key = String(item.name || "").trim().toLowerCase();
        const target = byLower.get(key);
        if (target && !usedTargets.has(target.name)) {
          usedTargets.add(target.name);
          usedItems.add(item);
          assigned.set(target.name, item);
        }
      }
      const leftoverItems = parsed.filter((it) => it && typeof it === "object" && !usedItems.has(it));
      let li = 0;
      for (const r of chunk) {
        if (assigned.has(r.name)) continue;
        while (li < leftoverItems.length) {
          const cand = leftoverItems[li++];
          const mapped = byLower.get(String(cand.name || "").trim().toLowerCase());
          if (mapped && assigned.has(mapped.name)) continue;
          assigned.set(r.name, cand);
          break;
        }
      }

      let okCount = 0;
      for (const r of chunk) {
        const item = assigned.get(r.name);
        if (!item) continue;
        const rawCat = String(item.category || "").trim();
        const matchedCat = CATEGORIES.find((c) => c.toLowerCase() === rawCat.toLowerCase());
        const rule = ruleCategorize(r);
        resultByName.set(r.name, {
          category: matchedCat || rule.category,
          recommendation: String(item.recommendation || r.desc || rule.recommendation).slice(0, 120),
          recommendation_zh: String(item.recommendation_zh || rule.recommendation_zh).slice(0, 80),
          tags: Array.isArray(item.tags) && item.tags.length ? item.tags.slice(0, 8) : (r.topics || []).slice(0, 8),
        });
        aiSolvedNames.add(r.name);
        okCount++;
      }
      console.log(`  Chunk ${ci + 1} AI-resolved ${okCount}/${chunk.length} plugins.`);
    }

    if (ci < chunks.length - 1) sleepSync(2000);
  }

  const missingCount = reposToClassify.filter((r) => !aiSolvedNames.has(r.name)).length;
  return { resultByName, aiSolvedNames, failedChunks, missingCount };
}

async function main() {
  if (!fs.existsSync("plugins.json")) {
    console.error("plugins.json not found. Run fetch-plugins.js first.");
    process.exit(1);
  }
  const repos = JSON.parse(fs.readFileSync("plugins.json", "utf8"));
  console.log(`Loaded ${repos.length} plugins`);

  let prevMap = new Map();
  if (fs.existsSync("categorized.json")) {
    try {
      const prev = JSON.parse(fs.readFileSync("categorized.json", "utf8"));
      if (Array.isArray(prev)) for (const item of prev) if (item && item.name) prevMap.set(item.name, item);
    } catch (e) {
      console.warn("Could not parse existing categorized.json, ignoring cache: " + e.message);
    }
  }

  const results = new Array(repos.length);
  const pending = [];
  const stats = { manual: 0, cached: 0, ai: 0, rule: 0 };

  repos.forEach((repo, i) => {
    const base = {
      name: repo.name,
      url: repo.url,
      stars: repo.stars,
      language: repo.lang || "Unknown",
      description: repo.desc || "",
      category: "Other",
      recommendation: "",
      recommendation_zh: "",
      tags: repo.topics || [],
    };

    const manual = MANUAL_CATEGORY_OVERRIDES[repo.name];
    if (manual) {
      results[i] = Object.assign({}, base, manual);
      stats.manual++;
      return;
    }

    const prev = prevMap.get(repo.name);
    if (!FORCE_AI && prev && prev.category && prev.category !== "Other" && CATEGORIES.includes(prev.category) && prev.recommendation) {
      results[i] = Object.assign({}, base, {
        category: prev.category,
        recommendation: prev.recommendation,
        recommendation_zh: prev.recommendation_zh || prev.recommendation,
        tags: Array.isArray(prev.tags) && prev.tags.length ? prev.tags : (repo.topics || []),
      });
      stats.cached++;
      return;
    }

    pending.push({ index: i, repo, base });
  });

  console.log(`Cache summary: ${stats.cached} reused, ${stats.manual} manual override, ${pending.length} to categorize (FORCE_AI_REFRESH=${FORCE_AI})`);

  if (pending.length > 0) {
    let resultByName = new Map();
    let aiSolvedNames = new Set();

    if (COPILOT_TOKEN) {
      const res = await classifyWithCopilot(pending.map((p) => p.repo));
      resultByName = res.resultByName;
      aiSolvedNames = res.aiSolvedNames;
      if (res.failedChunks > 0 || res.missingCount > 0) {
        console.log(`::warning title=Copilot partially failed::${res.missingCount} plugin(s) had no AI result and fell back to local rules.`);
      }
    } else {
      console.log("::warning title=COPILOT_PAT not configured::COPILOT_GITHUB_TOKEN is missing; using local rule-based categorization for pending plugins.");
    }

    for (const { index, repo, base } of pending) {
      if (aiSolvedNames.has(repo.name) && resultByName.has(repo.name)) {
        results[index] = Object.assign({}, base, resultByName.get(repo.name));
        stats.ai++;
      } else {
        results[index] = Object.assign({}, base, ruleCategorize(repo));
        stats.rule++;
      }
    }
  }

  fs.writeFileSync("categorized.json", JSON.stringify(results, null, 2));
  console.log(`Saved ${results.length} categorized plugins to categorized.json`);
  console.log(`Final sources -> manual: ${stats.manual}, cache reused: ${stats.cached}, Copilot AI: ${stats.ai}, rule fallback: ${stats.rule}`);
}

main().catch((e) => {
  console.error("categorize.js fatal error:", e);
  process.exit(1);
});

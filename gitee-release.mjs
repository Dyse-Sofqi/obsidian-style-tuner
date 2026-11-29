import { existsSync, readFileSync } from "fs";
import { execFileSync } from "child_process";

// 把 GitHub Release 镜像到 Gitee：创建 Gitee Release（正文取 CHANGELOG 对应小节），
// 上传三件资产（main.js / manifest.json / styles.css）。
//
// 用法：node gitee-release.mjs <tag>   （tag 缺省取 npm_package_version）
//
// 幂等：Gitee 上已有该 tag 的 release 就复用（不重建），已上传的资产跳过——
// 发版流程里重复调用是安全的。
//
// 凭据：Gitee token 走 `git credential fill`（protocol=https host=gitee.com），
// 不落盘、不进命令行参数。

const tag = process.argv[2] ?? process.env.npm_package_version;
if (!tag) {
  console.error("usage: node gitee-release.mjs <tag>");
  process.exit(1);
}

const ASSETS = ["main.js", "manifest.json", "styles.css"];
const MISSING = ASSETS.filter((name) => !existsSync(name));
if (MISSING.length > 0) {
  console.error(`缺少构建产物：${MISSING.join("、")}（先 npm run build）`);
  process.exit(1);
}

function git(args, input) {
  return execFileSync("git", args, { input, encoding: "utf8" }).trim();
}

function giteeToken() {
  const out = git(["credential", "fill"], "protocol=https\nhost=gitee.com\n\n");
  const line = out.split("\n").find((line) => line.startsWith("password="));
  if (!line) throw new Error("git credential 里没有 gitee token（host=gitee.com）");
  return line.slice("password=".length);
}

function githubToken() {
  return execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();
}

async function giteeApi(path, { method = "GET", body, isForm = false } = {}) {
  const headers = { Authorization: `token ${giteeToken()}` };
  let payload;
  if (body !== undefined) {
    if (isForm) {
      headers["Content-Type"] = `multipart/form-data; boundary=${body.boundary}`;
      payload = body.payload;
    } else {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
  }
  const response = await fetch(`https://gitee.com/api/v5${path}`, {
    method,
    headers,
    body: payload,
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Gitee ${method} ${path} → ${response.status}: ${text.slice(0, 300)}`);
  }
  return response.json();
}

function originOwnerRepo() {
  const url = git(["remote", "get-url", "origin"]);
  const match = url.match(/github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?$/);
  if (!match) throw new Error(`origin 不是 GitHub 地址：${url}`);
  return { owner: match[1], repo: match[2] };
}

// 正文：CHANGELOG 里该 tag 的小节 + 指向 CHANGELOG 的链接（与 GitHub Release 同源）
function releaseBody() {
  const changelog = readFileSync("CHANGELOG.md", "utf8");
  const start = changelog.indexOf(`## ${tag}`);
  if (start === -1) throw new Error(`CHANGELOG.md 里没有 ${tag} 的小节`);
  const next = changelog.indexOf("\n## ", start);
  const section = (next === -1 ? changelog : changelog.slice(0, next)).slice(start).trim();
  const { owner, repo } = originOwnerRepo();
  return `${section}\n\n完整更新记录见 [CHANGELOG.md](https://github.com/${owner}/${repo}/blob/main/CHANGELOG.md)。`;
}

async function multipartAttach(releaseId, filepath) {
  const filename = filepath.split("/").pop();
  const boundary = "----styletuner" + Date.now();
  const filedata = readFileSync(filepath);
  const payload = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
        "Content-Type: application/octet-stream\r\n\r\n",
    ),
    filedata,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return giteeApi(`/repos/${giteeRepo}/releases/${releaseId}/attach_files`, {
    method: "POST",
    body: { boundary, payload },
    isForm: true,
  });
}

// Gitee 仓库坐标：账号从 /user 取（gitee 的 login 与 GitHub 的大小写可能不同），
// 仓库名沿用 origin 的（镜像导入时同名）
const token = giteeToken();
const giteeLogin = (await fetch("https://gitee.com/api/v5/user", {
  headers: { Authorization: `token ${token}` },
}).then((r) => r.json())).login;
const { owner: originOwner, repo: originRepo } = originOwnerRepo();
const giteeRepo = `${giteeLogin}/${originRepo}`;
console.log(`gitee 仓库：${giteeRepo}`);

const existingResponse = await fetch(
  `https://gitee.com/api/v5/repos/${giteeRepo}/releases/tags/${encodeURIComponent(tag)}`,
  { headers: { Authorization: `token ${token}` } },
);
// 该 tag 没有 release 时 Gitee 返回 200 + null body（而非 404），要按「不存在」处理
let release = existingResponse.ok ? await existingResponse.json().catch(() => null) : null;
if (release && release.id) {
  console.log(`Gitee 上已有 ${tag} 的 release（id=${release.id}），复用不重建`);
} else {
  release = await giteeApi(`/repos/${giteeRepo}/releases`, {
    method: "POST",
    body: { tag_name: tag, name: tag, body: releaseBody(), target_commitish: "main" },
  });
  console.log(`Gitee release 已创建（id=${release.id}）`);
}

const attached = new Set((release.assets ?? []).map((asset) => asset.name));
for (const asset of ASSETS) {
  if (attached.has(asset)) {
    console.log(`已上传，跳过：${asset}`);
    continue;
  }
  await multipartAttach(release.id, asset);
  console.log(`已上传：${asset}`);
}

// 顺手把 release 正文与 CHANGELOG 对齐（复用已存在 release 时正文可能是旧的）；
// Gitee 的 PATCH 不支持部分更新，tag_name / name / body 必须全量带上
await giteeApi(`/repos/${giteeRepo}/releases/${release.id}`, {
  method: "PATCH",
  body: { tag_name: tag, name: tag, body: releaseBody(), target_commitish: "main" },
});

console.log(`完成：https://gitee.com/${giteeRepo}/releases/tag/${tag}`);

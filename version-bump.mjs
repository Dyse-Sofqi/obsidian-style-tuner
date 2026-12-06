import { readFileSync, writeFileSync } from "fs";

const targetVersion = process.env.npm_package_version;

// read minAppVersion from manifest.json and bump version to target version
let manifest = JSON.parse(readFileSync("manifest.json", "utf8"));
const { minAppVersion } = manifest;

// 版本号步进约束：只允许 0.0.1（patch）——发版流程见 HANDOVER.md。
// 落盘前拦一道，避免 `npm version minor|major` 把次 / 主版本一起抬上去。
let versions = JSON.parse(readFileSync("versions.json", "utf8"));
const previous = Object.keys(versions)
	.filter((version) => version !== targetVersion)
	.pop();
if (previous) {
	const [major, minor, patch] = previous.split(".").map(Number);
	const expected = `${major}.${minor}.${patch + 1}`;
	if (targetVersion !== expected) {
		console.error(
			`版本号只能按 0.0.1 步进：${previous} → ${expected}，收到的是 ${targetVersion}。\n` +
				`重跑同一版本时，请先确认 versions.json 里已有 ${targetVersion}。`
		);
		process.exit(1);
	}
}

manifest.version = targetVersion;
writeFileSync("manifest.json", JSON.stringify(manifest, null, "\t") + '\n');

// update versions.json with target version and minAppVersion from manifest.json
versions[targetVersion] = minAppVersion;
writeFileSync("versions.json", JSON.stringify(versions, null, "\t") + '\n');

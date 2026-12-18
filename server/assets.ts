import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

interface ListingAssetsPayload {
  iconUri: string | null;
  media: Array<{ id: string; title: string; caption: string; uri: string }>;
  overview: string;
  version: string;
  description: string;
}

let cachedAssets: ListingAssetsPayload | null = null;

async function findPluginRoot(): Promise<string | null> {
  const candidates: string[] = [process.cwd()];
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(here, path.resolve(here, ".."), path.resolve(here, "../.."));
  } catch {
    // Ignore when bundled without file URL.
  }

  const home = process.env.PASEO_HOME ?? path.join(homedir(), ".paseo");

  // Inspect Paseo config.json for the configured forkly directory (`path` or `directory`).
  try {
    const cfg = JSON.parse(await readFile(path.join(home, "config.json"), "utf8")) as {
      plugins?: Record<string, { path?: string; directory?: string; source?: string }>;
    };
    const entry = cfg.plugins?.forkly;
    if (entry?.path) candidates.push(entry.path);
    if (entry?.directory) candidates.push(entry.directory);
    if (entry?.source && path.isAbsolute(entry.source)) candidates.push(entry.source);
  } catch {
    // Ignore config read failures.
  }

  // Also check managed Git/npm installations under $PASEO_HOME/plugins/forkly/*.
  const managedDir = path.join(home, "plugins", "forkly");
  if (existsSync(managedDir)) {
    try {
      const subdirs = await readdir(managedDir, { withFileTypes: true });
      for (const sub of subdirs) {
        if (!sub.isDirectory()) continue;
        candidates.push(
          path.join(managedDir, sub.name, "checkout"),
          path.join(managedDir, sub.name, "node_modules", "forkly"),
          path.join(managedDir, sub.name),
        );
      }
    } catch {
      // Ignore unreadable managed dir.
    }
  }

  for (const dir of candidates) {
    if (existsSync(path.join(dir, "paseo-plugin.json")) && existsSync(path.join(dir, "assets"))) {
      return dir;
    }
  }
  return null;
}

async function readPngDataUri(filePath: string): Promise<string | null> {
  if (!existsSync(filePath)) return null;
  const bytes = await readFile(filePath);
  return `data:image/png;base64,${bytes.toString("base64")}`;
}

export async function getListingAssets(): Promise<ListingAssetsPayload> {
  if (cachedAssets) return cachedAssets;

  const root = await findPluginRoot();
  if (!root) {
    return {
      iconUri: null,
      media: [],
      overview: "",
      version: "1.4.5",
      description:
        "Native chat forking, universal message rewind & edit, pinned Context Start with live Context Window tracking, and unified Turn stats across Antigravity, Pi, Codex, Claude Code, OpenCode, and Devin CLI.",
    };
  }

  const [iconUri, heroUri, rewindUri, contextUri, beforeAfterUri, overview, manifestRaw, pkgRaw] =
    await Promise.all([
      readPngDataUri(path.join(root, "assets", "icon.png")),
      readPngDataUri(path.join(root, "assets", "hero.png")),
      readPngDataUri(path.join(root, "assets", "rewind.png")),
      readPngDataUri(path.join(root, "assets", "context.png")),
      readPngDataUri(path.join(root, "assets", "before-after.png")),
      readFile(path.join(root, "OVERVIEW.md"), "utf8").catch(() => ""),
      readFile(path.join(root, "paseo-plugin.json"), "utf8").catch(() => "{}"),
      readFile(path.join(root, "package.json"), "utf8").catch(() => "{}"),
    ]);

  const manifest = JSON.parse(manifestRaw) as { description?: string };
  const pkg = JSON.parse(pkgRaw) as { version?: string; description?: string };

  const media: ListingAssetsPayload["media"] = [];
  if (heroUri) {
    media.push({
      id: "hero",
      title: "Native Fork",
      caption: "Click Paseo's built-in fork icon to clone full conversation history up to that message (#n).",
      uri: heroUri,
    });
  }
  if (rewindUri) {
    media.push({
      id: "rewind",
      title: "Rewind & Edit",
      caption:
        "Brings Pi-style Rewind conversation to Antigravity, Codex, Claude Code, and Devin CLI, plus automatic Forkly fallback for OpenCode and Pi, with zero archived duplicates.",
      uri: rewindUri,
    });
  }
  if (contextUri) {
    media.push({
      id: "context",
      title: "Context Start",
      caption:
        "Toggle Context Start beside Rewind or Fork to keep model context only from that point onwards while keeping your full visible timeline intact, including across multi-harness sessions.",
      uri: contextUri,
    });
  }
  if (beforeAfterUri) {
    media.push({
      id: "before-after",
      title: "Before & After",
      caption: "Real native timeline history instead of a flattened Chat history summary attachment.",
      uri: beforeAfterUri,
    });
  }

  cachedAssets = {
    iconUri,
    media,
    overview,
    version: pkg.version ?? "1.0.0",
    description: manifest.description ?? pkg.description ?? "",
  };
  return cachedAssets;
}

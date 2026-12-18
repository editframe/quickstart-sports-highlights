#!/usr/bin/env node
// Runs the sports-highlights pipeline over its sources, including WebM game
// recordings that a URL source cannot read (it needs MP4 or MOV).
//
//   node examples/sports-highlights/run.mjs [--items id,id] [--fresh] [--upload-only]
//
// For each item that is not MP4 or MOV, the cached source (see
// examples/scripts/fetch-sources.mjs) is converted to H.264/AAC MP4 with the
// linuxserver/ffmpeg image and uploaded once to the token's organization; the
// file ID is remembered in $XDG_CACHE_HOME/editframe/example-uploads. MP4
// items run from their download URL. --upload-only prints the runs' inputs
// and stops, for template previews. The script then registers the templates,
// finds or creates the pipeline version as examples/scripts/run-example.mjs
// does, starts a group with one run per item, and hands the group to
// run-example.mjs --group to wait, approve reviews and collect the results.
//
// Requests authenticate with EDITFRAME_TOKEN against EDITFRAME_HOST (default
// https://editframe.com).
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { fetchSources } from "../scripts/fetch-sources.mjs";
import { exampleConfig, resolveTemplates } from "../scripts/run-example.mjs";

const DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const SLUG = path.basename(DIRECTORY);
const CHUNK_BYTES = 8 * 1024 * 1024;
const FFMPEG_IMAGE = "linuxserver/ffmpeg:latest";

const log = (message) => process.stderr.write(`${message}\n`);

function api() {
  const token = process.env.EDITFRAME_TOKEN;
  if (!token) throw new Error("Set EDITFRAME_TOKEN to an API key of the organization.");
  const host = (process.env.EDITFRAME_HOST ?? "https://editframe.com").replace(/\/$/, "");
  const request = async (method, route, body, headers = {}) => {
    const options = {
      method,
      headers: { Authorization: `Bearer ${token}`, ...headers },
      body,
    };
    for (let attempt = 1; ; attempt++) {
      const response = await fetch(`${host}${route}`, options);
      const text = await response.text();
      if (response.ok) return { status: response.status, data: text ? JSON.parse(text) : null };
      if ((response.status >= 500 || response.status === 429) && attempt < 4) {
        await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
        continue;
      }
      throw new Error(`${method} ${route}: ${response.status} ${text.slice(0, 500)}`);
    }
  };
  const json = (method, route, body, headers = {}) =>
    request(method, route, body === undefined ? undefined : JSON.stringify(body), {
      "Content-Type": "application/json",
      ...headers,
    });
  // Uploads are remembered per host and API key, without storing the key.
  const account = createHash("sha256").update(`${host}\n${token}`).digest("hex").slice(0, 16);
  return { request, json, account };
}

function uploadsDirectory(env = process.env) {
  const base = env.XDG_CACHE_HOME || path.join(homedir(), ".cache");
  return path.join(base, "editframe", "example-uploads");
}

function convert(input, output) {
  const directories = [...new Set([path.dirname(input), path.dirname(output)])];
  execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "--user",
      `${process.getuid()}:${process.getgid()}`,
      ...directories.flatMap((directory) => ["-v", `${directory}:${directory}`]),
      FFMPEG_IMAGE,
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      input,
      "-map",
      "0:v:0",
      "-map",
      "0:a:0?",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "19",
      "-pix_fmt",
      "yuv420p",
      "-g",
      "50",
      "-c:a",
      "aac",
      "-b:a",
      "160k",
      "-ac",
      "2",
      "-movflags",
      "+faststart",
      "-f",
      "mp4",
      output,
    ],
    { stdio: ["ignore", "inherit", "inherit"] },
  );
}

/** The org's file for an item that a URL source cannot read, converting and uploading it once. */
async function uploadedFile(client, item) {
  const directory = uploadsDirectory();
  await mkdir(directory, { recursive: true });
  const record = path.join(directory, `${client.account}-${item.sha256}.json`);
  const known = JSON.parse(await readFile(record, "utf8").catch(() => "null"));
  if (known?.file_id) {
    const { data } = await client
      .json("GET", `/api/v1/files/${known.file_id}`)
      .catch(() => ({ data: null }));
    if (data && data.status !== "failed") return data;
  }
  const { paths, failures } = await fetchSources([item], { log });
  if (!paths[item.id]) throw new Error(`${item.id}: ${failures[0]?.error ?? "not cached"}`);
  const mp4 = path.join(directory, `${item.sha256}.mp4`);
  if (!(await stat(mp4).catch(() => null))) {
    log(`${item.id}: converting to MP4`);
    const partial = `${mp4}.partial-${process.pid}.mp4`;
    convert(paths[item.id], partial);
    await rename(partial, mp4);
  }
  const size = (await stat(mp4)).size;
  const { data: file } = await client.json("POST", "/api/v1/files", {
    // Named as a club would name the upload; the reel's title card reads the teams from it.
    filename: `${item.title.replace(/[\\/:*?"<>|]+/g, " ").trim()}.mp4`,
    type: "video",
    byte_size: size,
    mime_type: "video/mp4",
  });
  log(`${item.id}: uploading ${size} bytes as file ${file.id}`);
  let offset = 0;
  for await (const chunk of createReadStream(mp4, { highWaterMark: CHUNK_BYTES })) {
    const end = offset + chunk.length - 1;
    await client.request("POST", `/api/v1/files/${file.id}/upload`, chunk, {
      "Content-Range": `bytes=${offset}-${end}/${size}`,
      "Content-Type": "application/octet-stream",
    });
    offset = end + 1;
  }
  await writeFile(record, `${JSON.stringify({ item: item.id, file_id: file.id }, null, 2)}\n`);
  for (;;) {
    const { data } = await client.json("GET", `/api/v1/files/${file.id}`);
    if (data.status === "ready") return data;
    if (data.status === "failed") throw new Error(`${item.id}: file ${file.id} failed to process`);
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
}

function readableInPlace(item) {
  return /\.(mp4|mov)$/i.test(new URL(item.download_url).pathname);
}

async function main() {
  const { values } = parseArgs({
    options: {
      items: { type: "string" },
      fresh: { type: "boolean", default: false },
      "upload-only": { type: "boolean", default: false },
    },
  });
  const definition = JSON.parse(await readFile(path.join(DIRECTORY, "pipeline.json"), "utf8"));
  const sources = JSON.parse(await readFile(path.join(DIRECTORY, "sources.json"), "utf8"));
  const config = JSON.parse(await readFile(path.join(DIRECTORY, "example.json"), "utf8"));
  const only = values.items ? values.items.split(",").filter(Boolean) : [];
  const example = exampleConfig(SLUG, sources, config, only);
  const client = api();

  const runs = [];
  for (const item of example.items) {
    if (readableInPlace(item)) {
      runs.push({ source_url: item.download_url, external_id: item.id });
    } else {
      const file = await uploadedFile(client, item);
      runs.push({ file_id: file.id, external_id: item.id });
    }
  }
  if (values["upload-only"]) {
    process.stdout.write(`${JSON.stringify(runs, null, 2)}\n`);
    return;
  }

  const resolved = await resolveTemplates(definition, DIRECTORY, async (template) => {
    const name = `${SLUG}-${template.name}-${createHash("sha256")
      .update(JSON.stringify([template.html, template.data_schema]))
      .digest("hex")
      .slice(0, 8)}`;
    const { status, data } = await client.json("POST", "/api/v1/pipelines/templates", {
      ...template,
      name,
    });
    log(`${status === 201 ? "registered" : "reusing"} template ${data.name} ${data.id}`);
    return data.id;
  });

  const pipelines = [];
  let cursor;
  do {
    const query = cursor ? `?limit=100&cursor=${encodeURIComponent(cursor)}` : "?limit=100";
    const { data } = await client.json("GET", `/api/v1/pipelines${query}`);
    pipelines.push(...data.pipelines);
    cursor = data.next_cursor;
  } while (cursor);
  let pipelineId = pipelines.find((candidate) => candidate.name === example.name)?.id;
  let version;
  if (!pipelineId) {
    const { data } = await client.json("POST", "/api/v1/pipelines", {
      name: example.name,
      definition: resolved,
    });
    pipelineId = data.id;
    version = data.latest_version.version;
    log(`created pipeline ${example.name} ${pipelineId} version ${version}`);
  } else {
    const { status, data } = await client.json(
      "POST",
      `/api/v1/pipelines/${pipelineId}/versions`,
      resolved,
    );
    version = data.version;
    log(`${status === 201 ? "created" : "reusing"} ${example.name} version ${version}`);
  }

  const key = createHash("sha256")
    .update(JSON.stringify([pipelineId, version, runs, values.fresh ? Date.now() : null]))
    .digest("hex");
  const { data: group } = await client.json(
    "POST",
    "/api/v1/pipeline-groups",
    {
      pipeline_id: pipelineId,
      version,
      runs,
      close: true,
      max_in_flight: example.maxInFlight,
      metadata: { example: SLUG },
    },
    { "Idempotency-Key": `example:${SLUG}:${key}` },
  );
  log(`group ${group.id}`);

  const collected = spawnSync(
    process.execPath,
    [path.join(DIRECTORY, "..", "scripts", "run-example.mjs"), SLUG, "--group", group.id],
    { stdio: "inherit" },
  );
  process.exitCode = collected.status ?? 1;
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});

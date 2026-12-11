#!/usr/bin/env node

const fs = require('node:fs/promises');
const path = require('node:path');
const { stderr, stdout } = require('node:process');

const DEFAULT_BASE_URL = (
  process.env.PD_ROUTER_BASE_URL || 'https://platform.paodingai.com/platform/'
).trim();
const DEFAULT_SERVICE_CODE = 'calliper';
const DEFAULT_COMPARE_ENDPOINT = '/compare/markdown';

function normalizeBaseUrl(url) {
  return (url || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
}

function normalizeServiceCode(serviceCode) {
  return (serviceCode || DEFAULT_SERVICE_CODE).trim() || DEFAULT_SERVICE_CODE;
}

function requireBearerToken() {
  const fromEnv = (process.env.PAODINGAI_API_KEY || '').trim();
  if (fromEnv) {
    return { token: fromEnv, source: 'PAODINGAI_API_KEY' };
  }
  const fallback = (process.env.CALLIPER_ACCESS_TOKEN || '').trim();
  if (fallback) {
    return { token: fallback, source: 'CALLIPER_ACCESS_TOKEN' };
  }
  throw new Error(
    'Missing bearer token. Set PAODINGAI_API_KEY (preferred) or CALLIPER_ACCESS_TOKEN before retrying.',
  );
}

function parseCompareConfig() {
  const raw = (process.env.CALLIPER_COMPARE_CONFIG || '{}').trim();
  if (!raw) return '{}';
  try {
    return JSON.stringify(JSON.parse(raw));
  } catch {
    throw new Error('CALLIPER_COMPARE_CONFIG must be valid JSON.');
  }
}

function buildOpenApiUrl(baseUrl, serviceCode, endpoint) {
  const normalizedEndpoint = String(endpoint || '').replace(/^\/+/, '');
  return `${baseUrl}/openapi/${serviceCode}/${normalizedEndpoint}`;
}

function buildAuthHeaders(apiKey, extra = {}) {
  return {
    Authorization: `Bearer ${apiKey}`,
    ...extra,
  };
}

async function parseResponse(response) {
  const contentType = response.headers.get('content-type') || '';
  const bodyText = await response.text();
  if (contentType.includes('application/json')) {
    try {
      return JSON.parse(bodyText);
    } catch {
      return { status: false, msg: bodyText || 'Invalid JSON response' };
    }
  }
  return bodyText;
}

function extractApiError(payload, fallback) {
  if (!payload) return fallback;
  if (typeof payload === 'string') return payload || fallback;
  if (typeof payload === 'object') {
    return payload.code || payload.msg || payload.message || JSON.stringify(payload);
  }
  return fallback;
}

function unwrapData(payload) {
  if (payload && typeof payload === 'object' && payload.data != null) {
    return payload.data;
  }
  return payload;
}

async function ensureInputFile(filePathArg, label) {
  if (!filePathArg) {
    throw new Error(
      'Usage: node calliper_host_check.js compare <left> <right> [output-markdown-path]',
    );
  }
  const resolvedPath = path.resolve(filePathArg);
  let stat;
  try {
    stat = await fs.stat(resolvedPath);
  } catch {
    throw new Error(`${label} file does not exist: ${resolvedPath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`${label} path is not a file: ${resolvedPath}`);
  }
  return resolvedPath;
}

function printJson(value) {
  stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function cmdCompare(argv) {
  const filePath1 = await ensureInputFile(argv[0], 'Left');
  const filePath2 = await ensureInputFile(argv[1], 'Right');
  const outputPath = argv[2] ? path.resolve(argv[2]) : null;
  const { token, source: tokenSource } = requireBearerToken();
  const baseUrl = normalizeBaseUrl();
  const serviceCode = normalizeServiceCode(process.env.PD_ROUTER_SERVICE_CODE);
  const compareEndpoint =
    (process.env.PD_ROUTER_COMPARE_ENDPOINT || DEFAULT_COMPARE_ENDPOINT).trim() ||
    DEFAULT_COMPARE_ENDPOINT;
  const compareConfig = parseCompareConfig();

  const formData = new FormData();
  formData.append(
    'file1',
    new Blob([await fs.readFile(filePath1)], { type: 'application/octet-stream' }),
    path.basename(filePath1),
  );
  formData.append(
    'file2',
    new Blob([await fs.readFile(filePath2)], { type: 'application/octet-stream' }),
    path.basename(filePath2),
  );
  formData.append('config', compareConfig);

  stderr.write(
    `[calliper-host-check] compare ${path.basename(filePath1)} vs ${path.basename(filePath2)} via ${baseUrl} (token=${tokenSource})\n`,
  );
  const response = await fetch(buildOpenApiUrl(baseUrl, serviceCode, compareEndpoint), {
    method: 'POST',
    headers: buildAuthHeaders(token),
    body: formData,
  });
  const payload = await parseResponse(response);
  if (!response.ok) {
    throw new Error(
      `Compare markdown failed (${response.status}): ${extractApiError(payload, 'Request failed')}`,
    );
  }
  const markdown =
    typeof payload === 'string'
      ? payload
      : payload?.data?.markdown || payload?.markdown || payload?.data || JSON.stringify(payload);
  const compareId = response.headers.get('x-compare-id') || '';
  if (!compareId) {
    throw new Error('Missing X-Compare-Id header from compare response');
  }
  if (outputPath) {
    await fs.writeFile(outputPath, String(markdown), 'utf8');
    stderr.write(`[calliper-host-check] raw markdown saved at ${outputPath}\n`);
  }
  printJson({
    compare_id: compareId,
    markdown: String(markdown),
    markdown_path: outputPath,
  });
}

async function apiGetJson(endpoint) {
  const { token } = requireBearerToken();
  const baseUrl = normalizeBaseUrl();
  const serviceCode = normalizeServiceCode(process.env.PD_ROUTER_SERVICE_CODE);
  const response = await fetch(buildOpenApiUrl(baseUrl, serviceCode, endpoint), {
    method: 'GET',
    headers: buildAuthHeaders(token),
  });
  const payload = await parseResponse(response);
  if (!response.ok) {
    throw new Error(`GET ${endpoint} failed (${response.status}): ${extractApiError(payload, 'Request failed')}`);
  }
  return unwrapData(payload);
}

async function cmdCandidates(argv) {
  const compareId = argv[0];
  if (!compareId) throw new Error('Usage: node calliper_host_check.js candidates <compare_id>');
  printJson(await apiGetJson(`compares/${encodeURIComponent(compareId)}/check/candidates`));
}

async function cmdEvidence(argv) {
  const compareId = argv[0];
  const idsArg = argv[1];
  const outDir = path.resolve(argv[2] || `./calliper-check-evidence/${compareId}`);
  if (!compareId || !idsArg) {
    throw new Error(
      'Usage: node calliper_host_check.js evidence <compare_id> <id1,id2,...> [output-dir]',
    );
  }
  const ids = idsArg
    .split(',')
    .map(part => part.trim())
    .filter(Boolean);
  if (ids.length === 0 || ids.length > 5) {
    throw new Error('ids must contain 1–5 integers');
  }
  const { token } = requireBearerToken();
  const baseUrl = normalizeBaseUrl();
  const serviceCode = normalizeServiceCode(process.env.PD_ROUTER_SERVICE_CODE);
  const payload = await apiGetJson(
    `compares/${encodeURIComponent(compareId)}/check/evidence?ids=${encodeURIComponent(ids.join(','))}`,
  );
  await fs.mkdir(outDir, { recursive: true });
  const items = [];
  for (const item of payload.items || []) {
    const saved = [];
    for (const shot of item.screenshots || []) {
      const urlPath = String(shot.url || '').replace(/^\/api\/v1\/pdrouter\//, '');
      const response = await fetch(buildOpenApiUrl(baseUrl, serviceCode, urlPath), {
        method: 'GET',
        headers: buildAuthHeaders(token),
      });
      if (!response.ok) {
        throw new Error(`download screenshot failed (${response.status}) for ${shot.url}`);
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      const fileName = `diff-${item.diff_id}-${shot.side}-p${shot.page}.png`;
      const filePath = path.join(outDir, fileName);
      await fs.writeFile(filePath, bytes);
      saved.push({ ...shot, path: filePath });
    }
    items.push({
      ...item,
      screenshots: saved,
    });
  }
  const unknownIds = Array.isArray(payload.unknown_ids) ? payload.unknown_ids : [];
  if (unknownIds.length > 0) {
    stderr.write(
      `[calliper-host-check] unknown_ids ignored: ${unknownIds.join(',')}. Use only candidate list diff_ids.\n`,
    );
  }
  printJson({
    compare_id: compareId,
    revision: payload.revision,
    output_dir: outDir,
    items,
    unknown_ids: unknownIds,
  });
}

async function cmdSubmit(argv) {
  const compareId = argv[0];
  const revision = argv[1];
  const verdictsPath = argv[2];
  if (!compareId || !revision || !verdictsPath) {
    throw new Error(
      'Usage: node calliper_host_check.js submit <compare_id> <revision> <verdicts.json>',
    );
  }
  const verdicts = JSON.parse(await fs.readFile(path.resolve(verdictsPath), 'utf8'));
  const body = Array.isArray(verdicts) ? { revision, verdicts } : verdicts;
  if (!body.revision) body.revision = revision;
  const { token } = requireBearerToken();
  const baseUrl = normalizeBaseUrl();
  const serviceCode = normalizeServiceCode(process.env.PD_ROUTER_SERVICE_CODE);
  const response = await fetch(
    buildOpenApiUrl(baseUrl, serviceCode, `compares/${encodeURIComponent(compareId)}/check/verdicts`),
    {
      method: 'PUT',
      headers: buildAuthHeaders(token, { 'content-type': 'application/json' }),
      body: JSON.stringify(body),
    },
  );
  const payload = await parseResponse(response);
  if (!response.ok) {
    throw new Error(`submit failed (${response.status}): ${extractApiError(payload, 'Request failed')}`);
  }
  printJson(unwrapData(payload));
}

async function cmdMarkdown(argv) {
  const compareId = argv[0];
  const apply = (argv[1] || 'apply').toLowerCase() !== 'raw';
  const outputPath = argv[2] ? path.resolve(argv[2]) : null;
  if (!compareId) {
    throw new Error('Usage: node calliper_host_check.js markdown <compare_id> [apply|raw] [output-path]');
  }
  const { token } = requireBearerToken();
  const baseUrl = normalizeBaseUrl();
  const serviceCode = normalizeServiceCode(process.env.PD_ROUTER_SERVICE_CODE);
  const qs = apply ? '?check=apply' : '';
  const response = await fetch(
    buildOpenApiUrl(baseUrl, serviceCode, `compares/${encodeURIComponent(compareId)}/markdown${qs}`),
    {
      method: 'GET',
      headers: buildAuthHeaders(token),
    },
  );
  const payload = await parseResponse(response);
  if (!response.ok) {
    throw new Error(`markdown failed (${response.status}): ${extractApiError(payload, 'Request failed')}`);
  }
  const markdown = typeof payload === 'string' ? payload : String(payload);
  if (outputPath) {
    await fs.writeFile(outputPath, markdown, 'utf8');
    stderr.write(`[calliper-host-check] markdown saved at ${outputPath}\n`);
  }
  stdout.write(markdown);
  if (!markdown.endsWith('\n')) stdout.write('\n');
}

async function main() {
  const [command, ...argv] = process.argv.slice(2);
  if (!command) {
    throw new Error(
      'Usage: node calliper_host_check.js <compare|candidates|evidence|submit|markdown> ...',
    );
  }
  if (command === 'compare') return cmdCompare(argv);
  if (command === 'candidates') return cmdCandidates(argv);
  if (command === 'evidence') return cmdEvidence(argv);
  if (command === 'submit') return cmdSubmit(argv);
  if (command === 'markdown') return cmdMarkdown(argv);
  throw new Error(`Unknown command: ${command}`);
}

main().catch(error => {
  stderr.write(
    `[calliper-host-check] ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});

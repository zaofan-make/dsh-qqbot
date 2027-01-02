import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { detectMarkdownImageMime, uploadMarkdownImage } from './md-media.js';
import { rewriteLocalMarkdownImagesToFileUrls } from '../im-bridge/sender.js';

const tempDirs: string[] = [];
function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'dsh-mdmedia-'));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('detectMarkdownImageMime（magic bytes 嗅探）', () => {
  it('准确识别 PNG / JPEG / GIF / WebP 魔数，拒绝未知格式', () => {
    expect(detectMarkdownImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('image/png');
    expect(detectMarkdownImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(detectMarkdownImageMime(Buffer.from('GIF89a'))).toBe('image/gif');
    expect(detectMarkdownImageMime(Buffer.from('RIFF\x00\x00\x00\x00WEBP'))).toBe('image/webp');
    expect(detectMarkdownImageMime(Buffer.from('BM\x00\x00\x00\x00\x00\x00\x00\x00'))).toBeNull();
  });
});

describe('uploadMarkdownImage（MIME 魔数修正与端到端上传契约）', () => {
  it('伪后缀 .png（实为 JPEG）与无扩展名 PNG 均按魔数修正 content_type、file_name 后缀与 PUT Content-Type', async () => {
    const dir = makeTempDir();
    // 最小有效 JPEG 头（含 SOF0 16x16）
    const fakePngButJpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x10, 0x00, 0x10, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
    ]);
    const p1 = join(dir, 'misnamed.png');
    writeFileSync(p1, fakePngButJpeg);

    // 无扩展名但内容是 PNG
    const minimalPng = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00, 0x08,
      0x08, 0x02, 0x00, 0x00, 0x00,
    ]);
    const p2 = join(dir, 'noext_image');
    writeFileSync(p2, minimalPng);

    const prepareBodies: Array<Record<string, unknown>> = [];
    const putHeaders: string[] = [];
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (_url: string, init?: { headers?: Record<string, string> }) => {
      const h = new Headers(init?.headers);
      putHeaders.push(String(h.get('content-type') ?? ''));
      return { ok: true, status: 200, headers: new Headers({ etag: '"mock"' }), text: async () => '' };
    }));

    const target = {
      apiCall: vi.fn().mockImplementation(async (_m: string, path: string, body?: Record<string, unknown>) => {
        if (path === '/v2/media-images') return { ok: true, data: { images: [] } };
        if (path === '/v2/media-images/prepare') {
          prepareBodies.push(body ?? {});
          return { ok: true, data: { upload_id: 'u1', presigned_url: 'https://cos.example/put' } };
        }
        if (path === '/v2/media-images/complete') {
          return { ok: true, data: { image_id: 'img1', url: 'qqbot-media://image/v1/abc' } };
        }
        return { ok: false, err: { human: 'unexpected' } };
      }),
    };

    const r1 = await uploadMarkdownImage(target, p1);
    expect(r1.ok).toBe(true);
    expect(prepareBodies[0]?.content_type).toBe('image/jpeg');
    expect(String(prepareBodies[0]?.file_name)).toMatch(/\.jpeg$/);
    expect(putHeaders[0]).toBe('image/jpeg');

    const r2 = await uploadMarkdownImage(target, p2);
    expect(r2.ok).toBe(true);
    expect(prepareBodies[1]?.content_type).toBe('image/png');
    expect(String(prepareBodies[1]?.file_name)).toMatch(/\.png$/);
    expect(putHeaders[1]).toBe('image/png');

    // 目录直接被 statSync 拦截
    const rDir = await uploadMarkdownImage(target, dir);
    expect(rDir.ok).toBe(false);
    expect(rDir.msg).toContain('不是普通文件');
  });
});

describe('rewriteLocalMarkdownImagesToFileUrls（飞书/TG 官方 IM Markdown 图文同发）', () => {
  it('将存在的本地绝对路径转为 file:// URL，编码括号，并跳过行内代码/围栏代码块/转义语法', () => {
    const input = [
      '看这张图：',
      '![封面](D:\\pics\\cover.png)',
      '![含括号](<D:\\pics\\a(1)b.png>)',
      '![网图](https://example.com/a.jpg)',
      '![缺失](D:\\pics\\missing.png)',
      '行内示例：`![示例](D:\\pics\\cover.png)`',
      '转义示例：\\![转义](D:\\pics\\cover.png)',
      '```md',
      '![围栏示例](D:\\pics\\cover.png)',
      '```',
    ].join('\n');

    const out = rewriteLocalMarkdownImagesToFileUrls(
      input,
      (p) => p.toLowerCase().endsWith('cover.png') || p.toLowerCase().endsWith('a(1)b.png'),
    );
    expect(out).toContain('![封面](file:///');
    expect(out).toContain('a%281%29b.png)');
    expect(out).toContain('![网图](https://example.com/a.jpg)');
    expect(out).toContain('![缺失](D:\\pics\\missing.png)');
    expect(out).toContain('行内示例：`![示例](D:\\pics\\cover.png)`');
    expect(out).toContain('转义示例：\\![转义](D:\\pics\\cover.png)');
    expect(out).toContain('```md\n![围栏示例](D:\\pics\\cover.png)\n```');
  });

  it('CommonMark 更长闭合围栏与缩进差异不会导致块后图片被误跳过', () => {
    const input = [
      '  ```md',
      '![块内示例](D:\\pics\\cover.png)',
      '````',
      '![块后真实图片](D:\\pics\\cover.png)',
    ].join('\n');

    const out = rewriteLocalMarkdownImagesToFileUrls(
      input,
      (p) => p.toLowerCase().endsWith('cover.png'),
    );
    expect(out).toContain('  ```md\n![块内示例](D:\\pics\\cover.png)\n````');
    expect(out).toContain('![块后真实图片](file:///');
  });
});

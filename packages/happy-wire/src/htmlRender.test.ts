import { describe, expect, it } from 'vitest';
import {
  buildHtmlRenderThemeCss,
  clampHtmlRenderHeight,
  createEnvelope,
  createHtmlRenderHeightFollower,
  createHtmlRenderThemeMessage,
  DEFAULT_DARK_HTML_RENDER_THEME,
  findViewportHeightUnit,
  HTML_RENDER_RPC_METHODS,
  htmlRenderEventSchema,
  htmlRenderFrameHeight,
  injectHtmlRenderBootstrap,
  readHtmlRenderHostMessage,
} from './index';

describe('htmlRender wire protocol', () => {
  it('validates html-render session envelopes', () => {
    const envelope = createEnvelope('agent', {
      t: 'html-render',
      htmlRender: {
        version: 1,
        id: 'hr-1',
        ref: 'att-123',
        title: 'Release Pipeline Overview',
        height: 540,
        heights: [
          [375, 720],
          [728, 540],
        ],
        size: 12345,
        encrypted: true,
      },
    });
    expect(envelope.ev.t).toBe('html-render');
    if (envelope.ev.t === 'html-render') {
      expect(envelope.ev.htmlRender.title).toBe('Release Pipeline Overview');
      expect(envelope.ev.htmlRender.heights).toEqual([
        [375, 720],
        [728, 540],
      ]);
    }
  });

  it('rejects out-of-range heights and unknown keys', () => {
    expect(
      htmlRenderEventSchema.safeParse({
        version: 1,
        id: 'hr-2',
        ref: 'att-1',
        title: 'Bad',
        height: 10,
        size: 100,
      }).success,
    ).toBe(false);

    expect(
      htmlRenderEventSchema.safeParse({
        version: 1,
        id: 'hr-2',
        ref: 'att-1',
        title: 'Bad',
        height: 400,
        size: 100,
        extra: true,
      }).success,
    ).toBe(false);
  });

  it('selects frame height from live measurement or pre-measured breakpoints', () => {
    const ref = {
      height: 520,
      heights: [
        [375, 760] as [number, number],
        [728, 520] as [number, number],
      ],
    };
    expect(htmlRenderFrameHeight(ref, 375)).toBe(760);
    expect(htmlRenderFrameHeight(ref, 728)).toBe(520);
    expect(htmlRenderFrameHeight(ref, 500)).toBe(760);
    expect(htmlRenderFrameHeight(ref, 728, 615.2)).toBe(616);
    expect(clampHtmlRenderHeight(9999)).toBe(2000);
    expect(clampHtmlRenderHeight(10)).toBe(80);
  });

  it('locks oscillating frame heights after 4 direction flips within 1 second', () => {
    const follow = createHtmlRenderHeightFollower();
    expect(follow(400, 100)).toBe(400);
    expect(follow(420, 200)).toBe(420); // up
    expect(follow(400, 300)).toBe(400); // flip 1
    expect(follow(420, 400)).toBe(420); // flip 2
    expect(follow(400, 500)).toBe(400); // flip 3
    expect(follow(420, 600)).toBe(420); // flip 4 -> locks at max(420, 400) = 420
    expect(follow(300, 700)).toBe(420); // stays locked
    expect(follow(800, 2000)).toBe(420); // stays locked
  });

  it('detects viewport height units while ignoring comments, strings, and data URLs', () => {
    expect(findViewportHeightUnit('<style>body { min-height: 100vh; }</style>')).toBe('100vh');
    expect(findViewportHeightUnit('<div style="height: 50dvh"></div>')).toBe('50dvh');
    expect(findViewportHeightUnit('<style>.box { height: 20vmax; }</style>')).toBe('20vmax');
    expect(findViewportHeightUnit('<!-- 100vh --><style>/* 100vh */ .a { content: "100vh"; height: 420px; }</style>')).toBeNull();
    expect(findViewportHeightUnit('<img src="data:image/png;base64,abc100vhdef">')).toBeNull();
  });

  it('injects bootstrap once and updates theme style cleanly', () => {
    const raw = '<!doctype html><html><head><title>Demo</title></head><body><p>Hello</p></body></html>';
    const first = injectHtmlRenderBootstrap(raw);
    expect(first).toContain('id="paws-theme"');
    expect(first).toContain('id="paws-html-render-bootstrap"');
    expect(first).toContain('name="viewport"');

    const second = injectHtmlRenderBootstrap(first, {
      theme: DEFAULT_DARK_HTML_RENDER_THEME,
      csp: "default-src 'none'; script-src 'unsafe-inline';",
    });
    expect(second.match(/id="paws-html-render-bootstrap"/g)?.length).toBe(1);
    expect(second).toContain('color-scheme:dark');
    expect(second).toContain('Content-Security-Policy');

    const spoofed =
      '<!doctype html><!-- <head> id="paws-html-render-bootstrap" --><html><head></head><body><p>id="paws-html-render-bootstrap"</p></body></html>';
    const hardened = injectHtmlRenderBootstrap(spoofed, {
      theme: DEFAULT_DARK_HTML_RENDER_THEME,
      csp: "default-src 'none'; script-src 'unsafe-inline'; connect-src 'none';",
    });
    expect(hardened).toContain('id="paws-html-render-csp"');
    expect(hardened).toContain('<script id="paws-html-render-bootstrap">');
    expect(hardened).toContain('<head><meta id="paws-html-render-csp"');
  });

  it('parses host bridge JSON-RPC messages safely', () => {
    expect(
      readHtmlRenderHostMessage({
        jsonrpc: '2.0',
        method: HTML_RENDER_RPC_METHODS.sizeChanged,
        params: { height: 612 },
      }),
    ).toEqual({ type: 'size-changed', height: 612 });

    expect(
      readHtmlRenderHostMessage(
        JSON.stringify({
          jsonrpc: '2.0',
          method: HTML_RENDER_RPC_METHODS.openLink,
          params: { url: 'https://example.com/docs' },
        }),
      ),
    ).toEqual({ type: 'open-link', url: 'https://example.com/docs' });

    expect(
      readHtmlRenderHostMessage({
        jsonrpc: '2.0',
        method: HTML_RENDER_RPC_METHODS.openLink,
        params: { url: 'javascript:alert(1)' },
      }),
    ).toBeNull();

    const themeMsg = createHtmlRenderThemeMessage(DEFAULT_DARK_HTML_RENDER_THEME);
    expect(themeMsg.method).toBe(HTML_RENDER_RPC_METHODS.themeChanged);
    expect(themeMsg.params.css).toBe(buildHtmlRenderThemeCss(DEFAULT_DARK_HTML_RENDER_THEME));
  });
});

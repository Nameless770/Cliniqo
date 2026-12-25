/**
 * A browser, minus the browser.
 *
 * WHY NOT PLAYWRIGHT. Adding it would mean a new dependency (CLAUDE.md says ask first),
 * a few hundred megabytes of browser binaries in CI, and a class of flake this project
 * has already been bitten by — three separate attempts to verify a flow through a real
 * browser this week ended with forms that silently never submitted.
 *
 * WHAT THIS DRIVES INSTEAD. Next renders every server-action form with full progressive
 * enhancement: a `method="POST"`, an `encType`, and hidden `$ACTION_REF_*` / `$ACTION_KEY`
 * fields carrying the action reference. That is the path a browser with JavaScript
 * disabled takes, and it runs the entire real stack — middleware and its CSP nonce, the
 * session cookie, the server action, the audited data layer, PostgreSQL, and the
 * re-rendered HTML. The only thing not exercised is client-side React, which is the one
 * layer that holds no authorization and no PHI rules.
 *
 * WHAT THAT MISSES, and `routerGet` / `routerSubmit` cover. With JavaScript running, the
 * same clicks reach the server as different requests: not "this page", but "the part of
 * this page I do not have yet". Layouts the browser already holds are not run for them.
 *
 * A useful side effect: every journey in this suite is also a proof the application works
 * without JavaScript, which for a clinic is an accessibility property worth having.
 */

const unescapeHtml = (value: string): string =>
  value
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

function attr(tag: string, name: string): string | null {
  const match = new RegExp(`\\s${name}="([^"]*)"`, 'i').exec(tag);
  return match ? unescapeHtml(match[1]!) : null;
}

export type ParsedForm = {
  /** Resolved absolute URL the form posts to. */
  action: string;
  method: string;
  /** Every control's current value, in submission order. */
  fields: [string, string][];
  html: string;
};

/**
 * Every form on the page, with its controls read out.
 *
 * Deliberately a parser over our OWN markup rather than a general-purpose one: the shapes
 * here are the components in src/components/ui, and a dependency-free reader of them is
 * far less machinery than a DOM implementation for the same result.
 */
export function parseForms(html: string, pageUrl: string): ParsedForm[] {
  const forms: ParsedForm[] = [];

  for (const match of html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)) {
    const openTag = `<form${match[1]}>`;
    const body = match[2]!;
    const fields: [string, string][] = [];

    for (const input of body.matchAll(/<input\b[^>]*>/gi)) {
      const tag = input[0];
      const name = attr(tag, 'name');
      if (!name) continue;
      const type = (attr(tag, 'type') ?? 'text').toLowerCase();
      // Unchecked boxes and radios are not submitted, exactly as a browser would do.
      if ((type === 'checkbox' || type === 'radio') && !/\schecked\b/i.test(tag))
        continue;
      fields.push([name, attr(tag, 'value') ?? '']);
    }

    for (const area of body.matchAll(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/gi)) {
      const name = attr(`<textarea${area[1]}>`, 'name');
      if (name) fields.push([name, unescapeHtml(area[2] ?? '')]);
    }

    for (const select of body.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/gi)) {
      const name = attr(`<select${select[1]}>`, 'name');
      if (!name) continue;
      const options = [...(select[2] ?? '').matchAll(/<option\b[^>]*>/gi)].map(
        (o) => o[0],
      );
      const selected = options.find((o) => /\sselected\b/i.test(o)) ?? options[0];
      fields.push([name, selected ? (attr(selected, 'value') ?? '') : '']);
    }

    forms.push({
      action: new URL(attr(openTag, 'action') || pageUrl, pageUrl).toString(),
      method: (attr(openTag, 'method') ?? 'GET').toUpperCase(),
      fields,
      html: match[0]!,
    });
  }

  return forms;
}

export type PageResponse = {
  status: number;
  url: string;
  html: string;
  /** Every URL passed through, so a test can assert where a redirect landed. */
  trail: string[];
};

/**
 * Next's own record of what is on screen, for a page under `(staff)`.
 *
 * Internal to Next, so an upgrade may change it. The journeys that use it include one as an
 * ordinary account, which fails if this stops being understood.
 */
function onScreenTree(path: string): string {
  let tree: unknown = ['__PAGE__', {}];
  for (const segment of ['(staff)', ...path.split('/').filter(Boolean)].reverse()) {
    tree = [segment, { children: tree }];
  }
  return encodeURIComponent(JSON.stringify(['', { children: tree }]));
}

/**
 * One user's session: a cookie jar and the requests made with it.
 *
 * Two clients in a test are two different people, which is how the cross-patient scoping
 * checks stay honest — they use a second jar rather than trusting a parameter.
 */
export class BrowserSession {
  private readonly cookies = new Map<string, string>();

  constructor(private readonly baseUrl: string) {}

  /**
   * Put a cookie in the jar as though the server had set it.
   *
   * For exactly one kind of test: handing the browser a token the application itself would
   * have issued on a step the suite cannot perform — the round trip through Google. The
   * token is still minted with the server's real secret and still verified by the server.
   */
  plantCookie(name: string, value: string): void {
    this.cookies.set(name, value);
  }

  /** For assertions about cookie flags — HttpOnly, SameSite, the __Host- prefix. */
  readonly rawSetCookies: string[] = [];

  private cookieHeader(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  private absorb(response: Response): void {
    for (const raw of response.headers.getSetCookie()) {
      this.rawSetCookies.push(raw);
      const [pair] = raw.split(';');
      const eq = pair!.indexOf('=');
      if (eq < 0) continue;
      const name = pair!.slice(0, eq).trim();
      const value = pair!.slice(eq + 1).trim();
      // An expiry in the past is a deletion, which is how sign-out must be observable.
      if (
        value === '' ||
        /expires=Thu, 01 Jan 1970/i.test(raw) ||
        /max-age=0/i.test(raw)
      ) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  private async follow(response: Response, trail: string[]): Promise<PageResponse> {
    let current = response;
    let hops = 0;

    while (current.status >= 300 && current.status < 400 && hops < 10) {
      const location = current.headers.get('location');
      if (!location) break;
      const next = new URL(location, current.url || this.baseUrl).toString();
      trail.push(next);

      /*
       * Stop at the edge of the application.
       *
       * Two reasons, and the second is the serious one. A test that followed a redirect
       * to accounts.google.com would make a real network call to Google — slow, flaky,
       * and reaching outside the suite. And this jar sends its cookies by name with no
       * domain check, so following off-origin would post the session cookie to somebody
       * else's server. The destination is recorded in the trail, which is what the
       * assertion actually needs.
       */
      if (new URL(next).origin !== new URL(this.baseUrl).origin) break;
      current = await fetch(next, {
        headers: { cookie: this.cookieHeader(), accept: 'text/html' },
        redirect: 'manual',
      });
      this.absorb(current);
      hops++;
    }

    return {
      status: current.status,
      url: trail[trail.length - 1] ?? this.baseUrl,
      html: await current.text(),
      trail,
    };
  }

  async get(path: string): Promise<PageResponse> {
    const url = new URL(path, this.baseUrl).toString();
    const response = await fetch(url, {
      headers: { cookie: this.cookieHeader(), accept: 'text/html' },
      redirect: 'manual',
    });
    this.absorb(response);
    return this.follow(response, [url]);
  }

  /** The raw response, unfollowed — for asserting on status codes and headers. */
  async head(path: string): Promise<Response> {
    const response = await fetch(new URL(path, this.baseUrl).toString(), {
      headers: { cookie: this.cookieHeader(), accept: 'text/html' },
      redirect: 'manual',
    });
    this.absorb(response);
    return response;
  }

  /** The form on `page` whose markup contains `find`, and its fields with `values` applied. */
  private fill(page: PageResponse, find: string, values: Record<string, string>) {
    const forms = parseForms(page.html, page.url);
    const form = forms.find((f) => f.html.includes(find));
    if (!form) {
      throw new Error(
        `no form matching ${JSON.stringify(find)} on ${page.url} (${forms.length} form(s) present)`,
      );
    }

    const overridden = new Set(Object.keys(values));
    const kept = form.fields.filter(([name]) => !overridden.has(name));
    return { form, fields: [...kept, ...Object.entries(values)] };
  }

  /**
   * Submit a form from a page, the way a browser without JavaScript would.
   *
   * `find` picks the form by a substring of its own markup — usually a field name — so a
   * page with several forms does not need brittle indices.
   */
  async submit(
    page: PageResponse,
    find: string,
    values: Record<string, string> = {},
  ): Promise<PageResponse> {
    const { form, fields } = this.fill(page, find, values);

    const body = new FormData();
    for (const [name, value] of fields) body.append(name, value);

    const response = await fetch(form.action, {
      method: form.method === 'GET' ? 'GET' : 'POST',
      headers: { cookie: this.cookieHeader(), accept: 'text/html' },
      body,
      redirect: 'manual',
    });
    this.absorb(response);
    return this.follow(response, [form.action]);
  }

  /**
   * Open a page the way a click does once JavaScript is running.
   *
   * `onScreen` is the staff page the click happens on. Naming it is what makes this a click:
   * the server then renders only what differs and skips the layout both pages share. Without
   * it, this is a router that has loaded nothing yet.
   *
   * Returns React's serialised tree: what the browser would show, redirects included.
   */
  async routerGet(path: string, onScreen?: string): Promise<string> {
    /* Redirects are followed: Next answers 307 to the same address with a cache key added. */
    const response = await fetch(new URL(path, this.baseUrl), {
      headers: {
        cookie: this.cookieHeader(),
        rsc: '1',
        ...(onScreen
          ? { 'next-router-state-tree': onScreenTree(onScreen), 'next-url': onScreen }
          : {}),
      },
    });
    this.absorb(response);
    return response.text();
  }

  /**
   * Submit a form the way the page does once JavaScript is running.
   *
   * When the action redirects, `payload` is already the page it redirects to.
   */
  async routerSubmit(
    page: PageResponse,
    find: string,
    values: Record<string, string> = {},
  ): Promise<{ payload: string; redirect: string | null }> {
    const { form, fields } = this.fill(page, find, values);
    const reference = fields.find(([name]) => /^\$ACTION_\d+:0$/.test(name));
    if (!reference) throw new Error(`${JSON.stringify(find)} posts to no server action`);

    /* React's encoding of `action(previousState, formData)`: field 0 holds the arguments, and
       `$K1` in it points at the form's own fields, each prefixed `_1_`. */
    const body = new FormData();
    for (const [name, value] of fields) {
      if (!name.startsWith('$ACTION')) body.append(`_1_${name}`, value);
    }
    body.append('0', '[{},"$K1"]');

    const response = await fetch(form.action, {
      method: 'POST',
      headers: {
        cookie: this.cookieHeader(),
        accept: 'text/x-component',
        'next-action': (JSON.parse(reference[1]) as { id: string }).id,
      },
      body,
      redirect: 'manual',
    });
    this.absorb(response);
    return {
      payload: await response.text(),
      redirect: response.headers.get('x-action-redirect')?.split(';')[0] ?? null,
    };
  }
}

/** Strip tags so an assertion reads the page's words rather than its markup. */
export function text(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

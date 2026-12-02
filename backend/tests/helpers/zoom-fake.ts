import assert from 'node:assert/strict';

/** Fake Zoom API: one fresh meeting per create, so tests can see which link each event got. */
export function zoomFake() {
  const meetings = new Map<string, any>();
  const calls: Array<{ method: string; path: string; body?: any }> = [];
  let sequence = 0;
  /** Answers api.zoom.us requests; returns null for every other host. */
  function handle(url: URL, method: string, body?: any): Response | null {
    if (url.hostname !== 'api.zoom.us') return null;
    calls.push({ method, path: url.pathname, body });
    if (method === 'POST' && url.pathname === '/v2/users/me/meetings') {
      const id = String(81000000000 + ++sequence);
      const meeting = { ...body, id: Number(id), join_url: `https://zoom.us/j/${id}` };
      meetings.set(id, meeting);
      return Response.json(meeting, { status: 201 });
    }
    const match = url.pathname.match(/^\/v2\/meetings\/(\d+)$/);
    assert.ok(match && method === 'DELETE', `unexpected Zoom ${method} ${url.pathname}`);
    meetings.delete(match[1]);
    return new Response(null, { status: 204 });
  }
  return { meetings, calls, handle };
}

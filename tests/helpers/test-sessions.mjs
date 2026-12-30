// Load all three packages from the same SDK, including in isolated installation probes.
export async function testSessions(ctx, load = name => import(`@deepseek-ai/${name}`)) {
  const [{ checkSessionLog }, { SessionDataService, ArraySessionData }, { SessionStore }] = await Promise.all([
    load('dsh-session'), load('dsh-session-data'), load('dsh-session-store'),
  ]);
  class MemoryData extends SessionDataService {
    async createData(header, options) {
      return new ArraySessionData(checkSessionLog(header.id, header, options.seed, options.inheritedEventCount, 'snapshot'), this);
    }
    async open() { throw new Error('Test sessions are created in memory, not reopened from disk'); }
  }
  new MemoryData(ctx);
  new SessionStore(ctx);
  return async (id, seed = []) => {
    const data = await ctx.sessionData.create(id, { cwd: '/project' }, { seed });
    const session = ctx.sessions.prepare(data, { mode: seed.length ? 'restore' : 'create' });
    const leave = ctx.sessions.enter(session);
    ctx.effect(() => async () => { leave(); await data.close(); });
    ctx.sessions.announce(session);
    return session;
  };
}

import type { Context } from '@deepseek-ai/cordis';
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session';

export function testSessions(ctx: Context): Promise<(id: SessionId, seed?: readonly SessionEvent[]) => Promise<Session>>;

export function validAccountSession(session: { sessionVersion?: number }, user: { sessionVersion: number; mustChangePassword: boolean }) {
  return (session.sessionVersion ?? 0) === user.sessionVersion && !user.mustChangePassword;
}

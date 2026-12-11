import { cookies } from "next/headers";
import { createSessionToken, hashPassword, passwordValidationError, readSessionToken, SESSION_COOKIE, sessionCookieOptions, verifyPassword } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

export async function POST(request: Request) {
  const jar = await cookies();
  const session = readSessionToken(jar.get(SESSION_COOKIE)?.value);
  if (!session) return Response.json({ error: "Invalid session." }, { status: 401 });
  const body = await request.json() as { currentPassword?: string; newPassword?: string };
  const user = await prisma.user.findUnique({ where: { id: session.userId } });
  if (!user?.passwordHash || (session.sessionVersion ?? 0) !== user.sessionVersion) return Response.json({ error: "Invalid or expired session." }, { status: 401 });
  if (!body.currentPassword || !verifyPassword(body.currentPassword, user.passwordHash)) return Response.json({ error: "The current password is incorrect." }, { status: 400 });
  const newPassword = body.newPassword || "";
  const validationError = passwordValidationError(newPassword);
  if (validationError) return Response.json({ error: validationError }, { status: 400 });
  if (verifyPassword(newPassword, user.passwordHash)) return Response.json({ error: "Choose a different password from the current one." }, { status: 400 });
  const updated = await prisma.user.updateMany({ where: { id: user.id, sessionVersion: user.sessionVersion, passwordHash: user.passwordHash }, data: { passwordHash: hashPassword(newPassword), mustChangePassword: false, sessionVersion: { increment: 1 } } });
  if (updated.count !== 1) return Response.json({ error: "Your session has expired. Please sign in again." }, { status: 401 });
  jar.set(SESSION_COOKIE, createSessionToken({ userId: user.id, username: user.username!, mustChangePassword: false, sessionVersion: user.sessionVersion + 1 }), sessionCookieOptions);
  return Response.json({ ok: true });
}

import { randomBytes, scryptSync } from "node:crypto";
import { config } from "dotenv";
import { PrismaClient } from "@prisma/client";

config({ path: ".env.local", quiet: true });
config({ quiet: true });

async function main() {
  if (process.env.CONFIRM_PAULO_RESET !== "yes") throw new Error("Set CONFIRM_PAULO_RESET=yes after the migration and deployment are complete.");
  const connection = process.env.DATABASE_URL;
  if (!connection) throw new Error("DATABASE_URL is not configured.");
  const host = new URL(connection).hostname;
  if (!host || host === "HOST.neon.tech") throw new Error("DATABASE_URL does not identify a real database.");
  const prisma = new PrismaClient();
  try {
    const matches = await prisma.user.findMany({ where: { username: { equals: "Paulo", mode: "insensitive" } }, select: { id: true, username: true, passwordHash: true, sessionVersion: true } });
    if (matches.length !== 1) throw new Error(`Expected exactly one Paulo account; found ${matches.length}. Nothing was changed.`);
    const user = matches[0];
    const temporaryPassword = `Pa9!${randomBytes(18).toString("base64url")}`;
    const salt = randomBytes(16).toString("hex");
    const passwordHash = `${salt}:${scryptSync(temporaryPassword, salt, 64).toString("hex")}`;
    const updated = await prisma.user.updateMany({ where: { id: user.id, sessionVersion: user.sessionVersion, passwordHash: user.passwordHash }, data: { passwordHash, mustChangePassword: true, sessionVersion: { increment: 1 } } });
    if (updated.count !== 1) throw new Error("The account changed during the operation. Nothing was changed; retry.");
    process.stdout.write(`Password reset for ${user.username} on ${host}.\nTemporary password (share privately): ${temporaryPassword}\n`);
  } finally { await prisma.$disconnect(); }
}
main().catch((error: unknown) => { process.stderr.write(`${error instanceof Error ? error.message : "Password reset failed."}\n`); process.exitCode = 1; });

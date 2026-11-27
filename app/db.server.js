import { PrismaClient } from "@prisma/client";

// Reuse the Prisma client across warm serverless functions to prevent connection exhaustion
const prisma = global.prismaGlobal ?? new PrismaClient();

global.prismaGlobal = prisma;

export default prisma;

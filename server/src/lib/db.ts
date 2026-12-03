import { PrismaClient } from '@prisma/client';

/**
 * Campos que no se cargan por defecto (serían pesados en listados); se piden explícitamente
 * con { omit: { campo: false } } donde hagan falta. Las copias de seguridad los recuperan
 * todos a partir de esta lista, así que si se añade uno aquí, la copia lo sigue incluyendo.
 */
export const OMITTED = { user: { avatar: true } } as const;

export const prisma = new PrismaClient({ omit: OMITTED });

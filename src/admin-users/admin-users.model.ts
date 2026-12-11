import { z } from 'zod';

// Field rules mirror ADMIN_USERS (DATABASE_SCHEMA.md §3.2) and adminLoginSchema in auth.model.ts.
const ROLE = z.enum(['ADMIN_OPS', 'ADMIN_BIZ', 'SUPER_ADMIN']);
const STATUS = z.enum(['ACTIVE', 'SUSPENDED']);
const username = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(50)
  .regex(/^[a-z0-9._-]+$/, 'Username only allows letters, numbers, dot, underscore and dash');
const email = z.string().trim().toLowerCase().email().max(100);
const password = z.string().min(8).max(128);
const fullName = z.string().trim().min(1).max(100);

export const listAdminUsersQuerySchema = z.object({
  search: z.string().trim().max(60).optional(),
  role: ROLE.optional(),
  status: STATUS.optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const createAdminUserSchema = z.object({ username, email, password, fullName, role: ROLE });

export const updateAdminUserSchema = z
  .object({ fullName: fullName.optional(), role: ROLE.optional(), status: STATUS.optional() })
  .refine((v) => Object.keys(v).length > 0, 'At least one field is required');

export const updateOwnProfileSchema = z
  .object({ fullName: fullName.optional(), email: email.optional() })
  .refine((v) => Object.keys(v).length > 0, 'At least one field is required');

export const changeOwnPasswordSchema = z
  .object({ currentPassword: password, newPassword: password })
  .refine((v) => v.currentPassword !== v.newPassword, {
    message: 'New password must differ from the current password',
    path: ['newPassword'],
  });

export const adminIdParamSchema = z.object({ adminId: z.coerce.number().int().positive() });

export type ListAdminUsersQueryDTO = z.infer<typeof listAdminUsersQuerySchema>;
export type CreateAdminUserDTO = z.infer<typeof createAdminUserSchema>;
export type UpdateAdminUserDTO = z.infer<typeof updateAdminUserSchema>;
export type UpdateOwnProfileDTO = z.infer<typeof updateOwnProfileSchema>;
export type ChangeOwnPasswordDTO = z.infer<typeof changeOwnPasswordSchema>;

/** SafeAdminDTO + createdAt; never exposes PASSWORD_HASH. */
export interface AdminUserDTO {
  adminId: number;
  username: string;
  email: string;
  fullName: string;
  role: z.infer<typeof ROLE>;
  status: z.infer<typeof STATUS>;
  createdAt: string;
}

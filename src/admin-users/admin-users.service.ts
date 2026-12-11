import { AppDataSource } from '../../db/data-source';
import { comparePassword, hashPassword } from '../../lib/crypto';
import { BadRequestError, ConflictError, NotFoundError } from '../../lib/errors';
import { PaginationMeta } from '../../lib/response';
import { AdminUserEntity, RefreshTokenEntity } from '../auth/auth.model';
import {
  AdminUserDTO,
  ChangeOwnPasswordDTO,
  CreateAdminUserDTO,
  ListAdminUsersQueryDTO,
  UpdateAdminUserDTO,
  UpdateOwnProfileDTO,
} from './admin-users.model';

function toDTO(a: AdminUserEntity): AdminUserDTO {
  return {
    adminId: a.adminId,
    username: a.username,
    email: a.email,
    fullName: a.fullName,
    role: a.role,
    status: a.status,
    createdAt: a.createdAt instanceof Date ? a.createdAt.toISOString() : new Date(a.createdAt).toISOString(),
  };
}

const repo = () => AppDataSource.getRepository(AdminUserEntity);

async function findOrThrow(adminId: number): Promise<AdminUserEntity> {
  const admin = await repo().findOne({ where: { adminId } });
  if (!admin) throw new NotFoundError('ADMIN_NOT_FOUND', 'Admin user not found');
  return admin;
}

async function assertEmailFree(email: string, exceptId?: number): Promise<void> {
  const other = await repo().findOne({ where: { email } });
  if (other && other.adminId !== exceptId) throw new ConflictError('EMAIL_EXISTS', `Email ${email} is already used`);
}

export class AdminUsersService {
  async list(query: ListAdminUsersQueryDTO): Promise<{ items: AdminUserDTO[]; meta: PaginationMeta }> {
    const qb = repo().createQueryBuilder('a').where('1 = 1');
    if (query.role) qb.andWhere('a.role = :role', { role: query.role });
    if (query.status) qb.andWhere('a.status = :status', { status: query.status });
    if (query.search) {
      qb.andWhere('(LOWER(a.username) LIKE :q OR LOWER(a.fullName) LIKE :q OR LOWER(a.email) LIKE :q)', {
        q: `%${query.search.toLowerCase()}%`,
      });
    }
    const { page, limit } = query;
    const [rows, total] = await qb
      .orderBy('a.adminId', 'ASC')
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();
    return { items: rows.map(toDTO), meta: { page, limit, total, totalPages: Math.ceil(total / limit) } };
  }

  async create(dto: CreateAdminUserDTO): Promise<AdminUserDTO> {
    if (await repo().findOne({ where: { username: dto.username } })) {
      throw new ConflictError('USERNAME_EXISTS', `Username ${dto.username} is already used`);
    }
    await assertEmailFree(dto.email);
    const saved = await repo().save(
      repo().create({
        username: dto.username,
        email: dto.email,
        fullName: dto.fullName,
        role: dto.role,
        status: 'ACTIVE',
        passwordHash: await hashPassword(dto.password),
      })
    );
    return toDTO(saved);
  }

  /** SUPER_ADMIN edits another admin. Suspending revokes that admin's refresh tokens. */
  async update(actorId: number, adminId: number, dto: UpdateAdminUserDTO): Promise<AdminUserDTO> {
    if (actorId === adminId && (dto.role !== undefined || dto.status !== undefined)) {
      throw new BadRequestError('CANNOT_CHANGE_OWN_ACCESS', 'You cannot change your own role or status');
    }
    const admin = await findOrThrow(adminId);
    Object.assign(admin, dto);
    const saved = await repo().save(admin);
    if (dto.status === 'SUSPENDED') {
      await AppDataSource.getRepository(RefreshTokenEntity).update({ adminId, isRevoked: false }, { isRevoked: true });
    }
    return toDTO(saved);
  }

  async updateOwnProfile(adminId: number, dto: UpdateOwnProfileDTO): Promise<AdminUserDTO> {
    const admin = await findOrThrow(adminId);
    if (dto.email) await assertEmailFree(dto.email, adminId);
    Object.assign(admin, dto);
    return toDTO(await repo().save(admin));
  }

  async changeOwnPassword(adminId: number, dto: ChangeOwnPasswordDTO): Promise<void> {
    const admin = await findOrThrow(adminId);
    if (!(await comparePassword(dto.currentPassword, admin.passwordHash))) {
      throw new BadRequestError('INVALID_CURRENT_PASSWORD', 'Current password is incorrect');
    }
    admin.passwordHash = await hashPassword(dto.newPassword);
    await repo().save(admin);
  }
}

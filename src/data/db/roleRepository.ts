import { prisma } from '../../config/database';
import { RoleRecord, RoleRepository } from '../../domain/roles/repository';

export class PrismaRoleRepository implements RoleRepository {
  async findAll(): Promise<RoleRecord[]> {
    return prisma.role.findMany({
      select: { id: true, name: true, isSuper: true, scopeType: true },
      orderBy: { id: 'asc' },
    });
  }
}

export const roleRepository = new PrismaRoleRepository();

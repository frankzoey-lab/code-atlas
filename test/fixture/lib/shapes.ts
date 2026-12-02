/** 기본 사용자 */
export interface Base {
  id: string;
}

export interface User extends Base {
  name: string;
  email?: string;
  role: Role;
}

export type Admin = User & { level: number };

export type Status = 'on' | 'off';

export enum Role {
  Admin = 'admin',
  Member = 'member',
}

export class CreateUserDto {
  name!: string;
  email?: string;
  tags: string[] = [];
}

export class UserService {
  find(id: string): Promise<User | undefined> {
    return Promise.resolve(id ? undefined : undefined);
  }
}

export function toAdmin(user: User, level: number): Admin {
  return { ...user, level };
}

export const statusOf = (input: CreateUserDto): Status => (input.name ? 'on' : 'off');

export interface UserInput extends Omit<User, 'role'> {
  password: string;
}

export type UserPatch = Partial<User> & { reason: string };

export function isAdmin(role: Role.Admin) {
  return !!role;
}

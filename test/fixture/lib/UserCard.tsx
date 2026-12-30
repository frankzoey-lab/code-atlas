import type { Role, User } from './shapes';

export function UserCard({ user }: { user: User }) {
  return <div>{user.name}</div>;
}

export function UserBadge(props: User) {
  return <span>{props.name}</span>;
}

export function loadUser(raw: unknown) {
  const pick = () => raw as Role;
  pick();
  return raw as User;
}

type FC<P> = (props: P) => unknown;
export const UserRow: FC<User> = (props) => <p>{props.name}</p>;

export function useUsers(load: () => Promise<unknown>) {
  return { queryFn: async () => (await load()) as User[] };
}

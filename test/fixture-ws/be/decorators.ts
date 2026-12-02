export const Controller = (_p?: string | { path: string }) => (_t: unknown) => {};
export const Get = (_p?: string) => (_t: unknown, _k: string) => {};
export const Post = (_p?: string) => (_t: unknown, _k: string) => {};
export const Delete = (_p?: string) => (_t: unknown, _k: string) => {};
export const SubscribeMessage = (_e: string) => (_t: unknown, _k: string) => {};
export const Body = (_f?: string) => (_t: unknown, _k: string, _i: number) => {};
export const Query = (_f?: string) => (_t: unknown, _k: string, _i: number) => {};
export const IsOptional = () => (_t: unknown, _k: string) => {};

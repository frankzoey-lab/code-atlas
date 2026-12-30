interface AxiosLike {
  get<T = unknown>(url: string, config?: object): Promise<{ data: T }>;
  post(url: string, body?: unknown, config?: object): Promise<{ data: unknown }>;
  patch(url: string, body?: unknown, config?: object): Promise<{ data: unknown }>;
  request(config: { url: string; method?: string }): Promise<unknown>;
}
declare const axios: AxiosLike & {
  (config: { url: string; method?: string }): Promise<unknown>;
  create(config: { baseURL?: string }): AxiosLike;
};
declare const request: AxiosLike;
declare const process: { env: Record<string, string | undefined> };

export interface CloudflareSqlCursor {
  toArray(): unknown[];
}
export interface CloudflareSqlStorage {
  exec(query: string, ...bindings: unknown[]): CloudflareSqlCursor;
}
export interface CloudflareStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  transaction<T>(work: () => Promise<T>): Promise<T>;
  setAlarm(time: number): Promise<void>;
  sql: CloudflareSqlStorage;
}
export interface CloudflareDurableObjectState {
  readonly storage: CloudflareStorage;
}
export interface CloudflareDurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}
export interface CloudflareEnv {
  readonly HAIL_SITE: CloudflareDurableObjectNamespace;
  readonly HAIL_WEBSITE_ORIGIN?: string;
  readonly HAIL_WEBSITE_PUSH_SECRET?: string;
  readonly HAIL_WEBSITE_PUSH_SECRET_NEXT?: string;
  readonly HAIL_WEBSITE_SESSION_SECRET?: string;
  readonly HAIL_WEBSITE_GITHUB_CLIENT_ID?: string;
  readonly HAIL_WEBSITE_GITHUB_CLIENT_SECRET?: string;
  readonly HAIL_WEBSITE_APPS?: string;
  readonly HAIL_WEBSITE_APP_ADDRESSES?: string;
  readonly HAIL_WEBSITE_CHANGES?: string;
  readonly HAIL_WEBSITE_CHANGE_KEY?: string;
  readonly HAIL_ALERT_MAIL?: {
    send(message: { from: string; to: string; subject: string; text: string }): Promise<unknown>;
  };
  readonly HAIL_WEBSITE_ALERT_FROM?: string;
  readonly HAIL_WEBSITE_ALERT_TO?: string;
}

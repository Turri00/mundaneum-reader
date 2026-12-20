/// <reference types="vite/client" />

declare const __BUILD_VERSION__: string;
declare const process: { env: Record<string, string | undefined> };

declare module 'node:child_process' {
  export function execFileSync(command: string, args: string[], options: { encoding: 'utf8' }): string;
}

declare module 'node:fs' {
  export function readdirSync(path: string): string[];
  export function readFileSync(path: string, encoding: 'utf8'): string;
  export function writeFileSync(path: string, content: string): void;
}

declare const Deno: {
  env: { get(name: string): string | undefined };
  serve(handler: (request: Request) => Response | Promise<Response>): void;
};

declare module 'npm:@supabase/supabase-js@2' {
  export * from '@supabase/supabase-js';
}

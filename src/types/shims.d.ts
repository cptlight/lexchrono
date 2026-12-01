declare module "mammoth" {
  export function convertToHtml(
    input: { arrayBuffer: ArrayBuffer } | { buffer: Uint8Array },
    options?: Record<string, unknown>,
  ): Promise<{ value: string; messages: unknown[] }>;
  const mammoth: { convertToHtml: typeof convertToHtml };
  export default mammoth;
}

declare module "postal-mime" {
  export interface EmailAddress {
    name?: string;
    address?: string;
  }
  export interface Email {
    subject?: string;
    from?: EmailAddress;
    to?: EmailAddress[];
    cc?: EmailAddress[];
    date?: string;
    text?: string;
    html?: string;
  }
  export default class PostalMime {
    static parse(source: ArrayBuffer | Uint8Array | string): Promise<Email>;
  }
}

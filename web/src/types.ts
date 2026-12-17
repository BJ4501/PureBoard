export type ItemType = 'text' | 'image' | 'file';
export type Filter = 'all' | ItemType | 'pinned';
export type Sort = 'newest' | 'oldest' | 'name' | 'size';

export interface Item {
  id: string;
  type: ItemType;
  name: string;
  text?: string;
  text_truncated?: boolean;
  snippet?: string;
  size: number;
  mime_type: string;
  created_at: string;
  last_used_at: string;
  pinned: boolean;
  expires_at: string | null;
}

export interface Listing {
  items: Item[];
  total: number;
  counts: Record<Filter, number>;
  used_bytes: number;
  max_total_bytes: number;
  max_file_bytes: number;
}

export interface Settings {
  version: string;
  retention_days: number;
}
export interface Session {
  authenticated: boolean;
  csrf_token?: string;
  error?: string;
  retry_after?: number;
  blocked_until?: string;
}
export interface UploadTask {
  id: string;
  file: File;
  pinSelection: number;
  pinned: boolean;
  progress: number;
  status:
    'queued' | 'uploading' | 'saving' | 'unknown' | 'rejected' | 'complete' | 'error' | 'cancelled';
  error?: string;
}

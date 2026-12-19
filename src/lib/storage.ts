// S3-compatible object storage (MinIO locally). Files never go in Postgres.
// Each service uses its own bucket and is the only one that reads it; other
// services get a file only through that service's HTTP API.
import {
  CreateBucketCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { env } from './config.js';
import { log } from './log.js';

export type Store = {
  bucket: string;
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  exists(key: string): Promise<boolean>;
  count(prefix: string): Promise<number>;
  /** Deletes every object in the bucket. Only used by the demo reset. */
  clear(): Promise<number>;
};

export async function openStore(bucket: string): Promise<Store> {
  const s3 = new S3Client({
    endpoint: env('S3_ENDPOINT', 'http://minio:9000'),
    region: 'us-east-1',
    forcePathStyle: true,
    // Only send checksums where S3 requires them: MinIO builds differ in which they accept.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    credentials: { accessKeyId: env('S3_ACCESS_KEY'), secretAccessKey: env('S3_SECRET_KEY') },
  });
  // MinIO may still be starting: retry, then create the bucket if it is missing.
  for (let i = 0; ; i++) {
    try {
      await s3.send(new HeadBucketCommand({ Bucket: bucket }));
      break;
    } catch (e) {
      const code = (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      if (code === 404) {
        await s3.send(new CreateBucketCommand({ Bucket: bucket })).catch((err) => {
          if (!/BucketAlreadyOwnedByYou|BucketAlreadyExists/.test(String(err))) throw err;
        });
        break;
      }
      if (i > 60) throw e;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  log.info('object store ready', { bucket });
  return {
    bucket,
    async put(key, body, contentType) {
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType }));
    },
    async get(key) {
      const r = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      return Buffer.from(await r.Body!.transformToByteArray());
    },
    async exists(key) {
      try {
        await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return true;
      } catch {
        return false;
      }
    },
    async count(prefix) {
      let n = 0;
      let token: string | undefined;
      do {
        const r = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }));
        n += r.KeyCount ?? 0;
        token = r.IsTruncated ? r.NextContinuationToken : undefined;
      } while (token);
      return n;
    },
    async clear() {
      let n = 0;
      for (;;) {
        const r = await s3.send(new ListObjectsV2Command({ Bucket: bucket, MaxKeys: 1000 }));
        const keys = (r.Contents ?? []).map((o) => ({ Key: o.Key! }));
        if (keys.length === 0) return n;
        const d = await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys, Quiet: true } }));
        // Refused deletes come back here, not as an exception; without this check the loop would list them forever.
        if (d.Errors?.length) throw new Error(`${bucket}: ${d.Errors.length} objects not deleted, first: ${d.Errors[0].Key} ${d.Errors[0].Code}`);
        n += keys.length;
      }
    },
  };
}

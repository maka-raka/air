/** Shared wire constants; no privileged runtime dependency. */
export const PushBundleProtocol = {
  Method: "POST",
  Path: "/v1/push",
  MediaType: "application/octet-stream",
  MetadataHeader: "x-air-proposal",
  MaxMetadataBytes: 2048,
  MaxBundleBytes: 32 * 1024 * 1024,
} as const;

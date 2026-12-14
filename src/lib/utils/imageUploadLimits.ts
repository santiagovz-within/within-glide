/** Original still-image uploads: reject oversized files instead of downsizing. */
export const IMAGE_UPLOAD_HARD_LIMIT_BYTES = 100 * 1024 * 1024;
export const IMAGE_UPLOAD_MAX_DIMENSION = 8192;
export const IMAGE_UPLOAD_MAX_PIXELS = IMAGE_UPLOAD_MAX_DIMENSION ** 2;

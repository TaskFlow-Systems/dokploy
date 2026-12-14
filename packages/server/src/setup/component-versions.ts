// Every component version the fork installs. install-agenthits.sh, the
// Dockerfile, the CI workflow and the Railpack picker in the UI repeat these
// values; apps/dokploy/__test__/server/component-versions-sync.test.ts fails
// when they drift from this object.
export const PINNED_VERSIONS = {
	node: "26.14.0",
	docker: "29.10.1",
	traefik: "3.7.20",
	postgres: "18.7",
	redis: "8.10.4",
	nixpacks: "1.41.0",
	railpack: "0.44.0",
	buildpacks: "0.40.11",
	rclone: "1.76.0",
	age: "1.4.0",
} as const;

// The panel's Redis runs the Alpine variant: on 2026-11-13 the Debian tags of
// redis 8.x had not been rebuilt for a week and still shipped zlib1g with two
// fixed high CVEs, while redis:8.10.3-alpine scanned clean.
export const REDIS_IMAGE = `redis:${PINNED_VERSIONS.redis}-alpine`;

export const NIXPACKS_VERSION = PINNED_VERSIONS.nixpacks;
export const RAILPACK_VERSION = PINNED_VERSIONS.railpack;
export const BUILDPACKS_VERSION = PINNED_VERSIONS.buildpacks;
export const AGE_VERSION = PINNED_VERSIONS.age;

export const AGE_RELEASE_ARCHIVES = {
	amd64: {
		url: `https://github.com/FiloSottile/age/releases/download/v${PINNED_VERSIONS.age}/age-v${PINNED_VERSIONS.age}-linux-amd64.tar.gz`,
		sha256: "63d2f666efd5456eff86c956449ecb322f2b6eb6c5a5af4714ebb318650867cd",
	},
	arm64: {
		url: `https://github.com/FiloSottile/age/releases/download/v${PINNED_VERSIONS.age}/age-v${PINNED_VERSIONS.age}-linux-arm64.tar.gz`,
		sha256: "2d6f8a8c3eb30f365103993601a71fce71e57eeccf6a4c43c42192f899eab436",
	},
} as const;

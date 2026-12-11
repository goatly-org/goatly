// for the tests (test/native.test.ts compares `prebuilt` with src/node/native.ts's copy)
export declare function binaryName(platform?: string, arch?: string): string
export declare function sharpLibvipsPackage(platform?: string, arch?: string): string
export declare const prebuilt: string[]
export declare const oldestGlibc: string
export declare const oldestMacos: Record<string, string>

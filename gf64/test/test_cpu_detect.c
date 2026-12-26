/*
 * gf64_detect_method_internal() in gf64/cpu_detect.c, for processors other
 * than the one the test runs on.
 *
 * Includes the real cpu_detect.c, with a CPUID and XCR0 of its own
 * (GF64_CPU_DETECT_MOCK_CPUID) and with the result of the ZMM probe set by
 * hand. gf64_cpuid itself is tested in test_cpuid.c.
 *
 * What must never happen: a method whose kernels the processor cannot run.
 * GF64_AVX2 stands for kernels that use the 256-bit VPCLMULQDQ, which most
 * processors with AVX2 from before 2020 do not have.
 */

#include <stdio.h>
#include <stdint.h>

#define GF64_CPU_DETECT_MOCK_CPUID
static unsigned int mock_1_ecx, mock_7_ebx, mock_7_ecx;
static uint64_t mock_xcr0;

static void gf64_cpuid(int leaf, int subleaf, unsigned int *eax, unsigned int *ebx, unsigned int *ecx, unsigned int *edx) {
	*eax = *ebx = *ecx = *edx = 0;
	if (subleaf != 0) return;
	if (leaf == 1) *ecx = mock_1_ecx;
	if (leaf == 7) { *ebx = mock_7_ebx; *ecx = mock_7_ecx; }
}

static uint64_t gf64_xgetbv(uint32_t xcr) {
	(void)xcr;
	return mock_xcr0;
}

#include "../cpu_detect.c"

/* cpuid 1.0 ECX */
#define SSE3        (1u << 0)
#define PCLMULQDQ   (1u << 1)
#define SSSE3       (1u << 9)
#define FMA         (1u << 12)
#define OSXSAVE     (1u << 27)
#define AVX         (1u << 28)
/* cpuid 7.0 EBX */
#define AVX2        (1u << 5)
#define AVX512F     (1u << 16)
/* cpuid 7.0 ECX */
#define VPCLMULQDQ  (1u << 10)
#define AVX512_VNNI (1u << 11)
#define VPOPCNTDQ   (1u << 14)

#define WESTMERE (SSE3 | PCLMULQDQ | SSSE3)
#define HASWELL  (WESTMERE | FMA | OSXSAVE | AVX)

/* XCR0: which registers the operating system saves */
#define OS_SSE    0x03u
#define OS_AVX    0x07u
#define OS_AVX512 0xE7u

static const struct {
	const char *name;
	unsigned int ecx1, ebx7, ecx7;
	uint64_t xcr0;
	int zmm_works;
	GF64Method method;
	int vpclmulqdq_512;
} processors[] = {
	/* AVX2 without VPCLMULQDQ: these crashed in the AVX2 kernels */
	{"Haswell, Broadwell, Skylake, Comet Lake, Zen, Zen 2", HASWELL, AVX2, 0, OS_AVX, 0, GF64_SSSE3, 0},
	{"Skylake-X", HASWELL, AVX2 | AVX512F, 0, OS_AVX512, 1, GF64_SSSE3, 0},
	{"Cascade Lake", HASWELL, AVX2 | AVX512F, AVX512_VNNI, OS_AVX512, 1, GF64_SSSE3, 0},
	{"Knights Mill (VPOPCNTDQ, no VPCLMULQDQ)", HASWELL, AVX2 | AVX512F, VPOPCNTDQ, OS_AVX512, 1, GF64_SSSE3, 0},
	/* AVX and FMA, but no AVX2 */
	{"Piledriver, Steamroller", HASWELL, 0, 0, OS_AVX, 0, GF64_SSSE3, 0},
	/* VPCLMULQDQ without AVX-512: must stay with the AVX2 kernels */
	{"Zen 3, Alder Lake", HASWELL, AVX2, VPCLMULQDQ, OS_AVX, 0, GF64_AVX2, 0},
	/* The kernels do not use FMA (cubic review 6517200029, comment 5062917019) */
	{"Zen 3 under a hypervisor that hides FMA", HASWELL & ~FMA, AVX2, VPCLMULQDQ, OS_AVX, 0, GF64_AVX2, 0},
	{"Zen 3 on a system that does not save YMM", HASWELL, AVX2, VPCLMULQDQ, OS_SSE, 0, GF64_SSSE3, 0},
	/* Everything */
	{"Ice Lake, Zen 4", HASWELL, AVX2 | AVX512F, VPCLMULQDQ | AVX512_VNNI | VPOPCNTDQ, OS_AVX512, 1, GF64_AVX512, 1},
	{"Zen 4 on a system that does not save ZMM", HASWELL, AVX2 | AVX512F, VPCLMULQDQ | VPOPCNTDQ, OS_AVX, 1, GF64_AVX2, 0},
	{"Zen 4 whose hypervisor traps ZMM", HASWELL, AVX2 | AVX512F, VPCLMULQDQ | VPOPCNTDQ, OS_AVX512, 0, GF64_AVX2, 1},
	/* Nothing */
	{"Westmere", WESTMERE, 0, 0, OS_SSE, 0, GF64_SSSE3, 0},
	{"no SSSE3", 0, 0, 0, OS_SSE, 0, GF64_SCALAR, 0},
};

static const char *const method_names[] = {"AVX512", "AVX2", "SSSE3", "SCALAR"};

int main(void) {
	int failed = 0;
	size_t count = sizeof(processors) / sizeof(processors[0]);

	for (size_t i = 0; i < count; i++) {
		mock_1_ecx = processors[i].ecx1;
		mock_7_ebx = processors[i].ebx7;
		mock_7_ecx = processors[i].ecx7;
		mock_xcr0 = processors[i].xcr0;
		/* As if gf64_zmm_probe() had already run */
		zmm_probe_cached = gf64_zmm_works = processors[i].zmm_works;

		GF64Method method = gf64_detect_method_internal();
		int vpclmulqdq_512 = gf64_has_vpclmulqdq_probe();
		int ok = method == processors[i].method && vpclmulqdq_512 == processors[i].vpclmulqdq_512;
		printf("%s: %s: %s", ok ? "PASS" : "FAIL", processors[i].name, method_names[method]);
		if (!ok) {
			printf(" and VPCLMULQDQ for ZMM %d, expected %s and %d",
			       vpclmulqdq_512, method_names[processors[i].method], processors[i].vpclmulqdq_512);
			failed++;
		}
		printf("\n");
	}

	printf("%d of %d failed\n", failed, (int)count);
	return failed ? 1 : 0;
}

/*
 * gf64_cpuid() in gf64/cpu_detect.c has to return what the processor says.
 *
 * It used to put the old EBX back before the compiler read EBX as a result,
 * so *ebx was whatever the caller had left in the register, and AVX-512 was
 * found or not at random. The other tests of the detection bring their own
 * gf64_cpuid and cannot notice that.
 *
 * Needs GCC on x86 (elsewhere gf64_cpuid is another function).
 */

#include "../cpu_detect.c"
#include <stdio.h>

#if defined(__GNUC__) && !defined(__clang__) && !defined(__INTEL_COMPILER) && (defined(__x86_64__) || defined(__i386__))
#include <cpuid.h>

typedef struct { unsigned int eax, ebx, ecx, edx; } Regs;

/* Calls the function under test with a known value left behind in EBX. */
__attribute__((noinline)) static void ask_ours(int leaf, unsigned int left_behind, Regs *r) {
	__asm__ __volatile__ ("" : : "b"(left_behind));
	gf64_cpuid(leaf, 0, &r->eax, &r->ebx, &r->ecx, &r->edx);
}

__attribute__((noinline)) static void ask_compiler(int leaf, Regs *r) {
	__cpuid_count(leaf, 0, r->eax, r->ebx, r->ecx, r->edx);
}

int main(void) {
	static const int leaves[] = {0, 7};  /* 1 has the number of the core in EBX */
	static const unsigned int junk[] = {0u, 0xFFFFFFFFu, 0x12345678u, 1u << 16};
	int failed = 0;

	for (size_t l = 0; l < sizeof(leaves) / sizeof(leaves[0]); l++) {
		for (size_t j = 0; j < sizeof(junk) / sizeof(junk[0]); j++) {
			Regs ours, truth;
			ask_ours(leaves[l], junk[j], &ours);
			ask_compiler(leaves[l], &truth);
			if (ours.eax != truth.eax || ours.ebx != truth.ebx ||
			    ours.ecx != truth.ecx || ours.edx != truth.edx) {
				printf("FAIL: leaf %d, EBX was %08x: got %08x %08x %08x %08x, the processor says %08x %08x %08x %08x\n",
				       leaves[l], junk[j], ours.eax, ours.ebx, ours.ecx, ours.edx,
				       truth.eax, truth.ebx, truth.ecx, truth.edx);
				failed++;
			}
		}
	}
	printf("%s\n", failed ? "FAILED" : "PASS: gf64_cpuid returns what the processor says");
	return failed ? 1 : 0;
}
#else
int main(void) {
	printf("SKIP: not GCC on x86\n");
	return 0;
}
#endif

import { beforeEach, describe, expect, it, vi } from "vitest";

const hookRuntime = vi.hoisted(() => {
	type EffectEntry = {
		deps?: readonly unknown[];
		cleanup?: () => void;
		fn?: () => undefined | (() => void);
		pending: boolean;
	};
	type MemoEntry = { value: unknown; deps?: readonly unknown[] };

	let slots: unknown[] = [];
	let index = 0;
	let rendering = false;
	let needsRerender = false;
	let effects: EffectEntry[] = [];

	const depsEqual = (a?: readonly unknown[], b?: readonly unknown[]) => {
		if (!a || !b || a.length !== b.length) return false;
		return a.every((item, i) => Object.is(item, b[i]));
	};

	const reset = () => {
		for (const entry of effects) {
			entry.cleanup?.();
		}
		slots = [];
		effects = [];
		index = 0;
		rendering = false;
		needsRerender = false;
	};

	const useState = <T>(initial: T | (() => T)) => {
		const slot = index++;
		if (!(slot in slots)) {
			slots[slot] =
				typeof initial === "function" ? (initial as () => T)() : initial;
		}
		const setState = (next: T | ((prev: T) => T)) => {
			const prev = slots[slot] as T;
			const value =
				typeof next === "function" ? (next as (p: T) => T)(prev) : next;
			if (!Object.is(prev, value)) {
				slots[slot] = value;
				if (rendering) {
					needsRerender = true;
				}
			}
		};
		return [slots[slot] as T, setState] as const;
	};

	const useReducer = <S, A, I = S>(
		reducer: (state: S, action: A) => S,
		initialArg: I,
		init?: (arg: I) => S,
	) => {
		const slot = index++;
		if (!(slot in slots)) {
			slots[slot] = init ? init(initialArg) : initialArg;
		}
		const dispatch = (action: A) => {
			const prev = slots[slot] as S;
			const next = reducer(prev, action);
			if (!Object.is(prev, next)) {
				slots[slot] = next;
				if (rendering) {
					needsRerender = true;
				}
			}
		};
		return [slots[slot] as S, dispatch] as const;
	};

	const useCallback = <T extends (...args: never[]) => unknown>(
		fn: T,
		deps?: readonly unknown[],
	): T => {
		const slot = index++;
		const existing = slots[slot] as MemoEntry | undefined;
		if (!existing || !depsEqual(existing.deps, deps)) {
			slots[slot] = { value: fn, deps };
		}
		return (slots[slot] as MemoEntry).value as T;
	};

	const useEffect = (
		fn: () => undefined | (() => void),
		deps?: readonly unknown[],
	) => {
		const slot = index++;
		const existing = slots[slot] as EffectEntry | undefined;
		if (!existing || !depsEqual(existing.deps, deps)) {
			const entry: EffectEntry = {
				deps,
				cleanup: existing?.cleanup,
				fn,
				pending: true,
			};
			slots[slot] = entry;
			if (!existing) {
				effects.push(entry);
			} else {
				const idx = effects.indexOf(existing);
				if (idx >= 0) effects[idx] = entry;
			}
		}
	};

	const render = <T>(fn: () => T): T => {
		let result!: T;
		let passes = 0;
		do {
			if (++passes > 25) {
				throw new Error("Too many re-renders in hook test harness");
			}
			index = 0;
			rendering = true;
			needsRerender = false;
			result = fn();
			rendering = false;
		} while (needsRerender);

		for (const entry of effects) {
			if (entry.pending && entry.fn) {
				entry.pending = false;
				entry.cleanup?.();
				const cleanup = entry.fn();
				entry.cleanup = typeof cleanup === "function" ? cleanup : undefined;
			}
		}

		if (effects.some((entry) => entry.pending)) {
			return render(fn);
		}
		return result;
	};

	return { reset, render, useState, useReducer, useCallback, useEffect };
});

vi.mock("react", async (importOriginal) => {
	const actual = await importOriginal<typeof import("react")>();
	return {
		...actual,
		useState: hookRuntime.useState,
		useReducer: hookRuntime.useReducer,
		useCallback: hookRuntime.useCallback,
		useEffect: hookRuntime.useEffect,
	};
});

import { usePanelOnlyDelete } from "@/components/shared/panel-only-delete";
import { reducePanelOnlyDeleteError } from "@/utils/panel-only-delete";

const preconditionError = (message = "SSH timed out") =>
	Object.assign(new Error(message), {
		data: { code: "PRECONDITION_FAILED" },
	});

describe("usePanelOnlyDelete state transitions", () => {
	beforeEach(() => {
		hookRuntime.reset();
	});

	it("does not memorize offerImmediately in state once the running build finishes", () => {
		let hook = hookRuntime.render(() => usePanelOnlyDelete(true));
		expect(hook.offered).toBe(true);
		expect(hook.enabled).toBe(false);

		hook = hookRuntime.render(() => usePanelOnlyDelete(false));
		expect(hook.offered).toBe(false);
		expect(hook.enabled).toBe(false);
	});

	it("clears enabled in state when a build finishes with the box ticked so a later PRECONDITION_FAILED starts unchecked", () => {
		let hook = hookRuntime.render(() => usePanelOnlyDelete(false));
		expect(hook.offered).toBe(false);
		expect(hook.enabled).toBe(false);

		// Running build surfaces the option; user ticks it.
		hook = hookRuntime.render(() => usePanelOnlyDelete(true));
		expect(hook.offered).toBe(true);
		expect(hook.enabled).toBe(false);

		hook.setEnabled(true);
		hook = hookRuntime.render(() => usePanelOnlyDelete(true));
		expect(hook.offered).toBe(true);
		expect(hook.enabled).toBe(true);

		// Build finishes while the box was ticked; option disappears.
		hook = hookRuntime.render(() => usePanelOnlyDelete(false));
		expect(hook.offered).toBe(false);
		expect(hook.enabled).toBe(false);

		// Normal delete now fails with PRECONDITION_FAILED; box must reappear unchecked.
		hook.recordError(preconditionError("SSH timed out"));
		hook = hookRuntime.render(() => usePanelOnlyDelete(false));
		expect(hook.offered).toBe(true);
		expect(hook.enabled).toBe(false);
		expect(hook.errorMessage).toBe("SSH timed out");
	});

	it("handles the same sequence when mounted directly with offerImmediately = true", () => {
		let hook = hookRuntime.render(() => usePanelOnlyDelete(true));
		hook.setEnabled(true);
		hook = hookRuntime.render(() => usePanelOnlyDelete(true));
		expect(hook.offered).toBe(true);
		expect(hook.enabled).toBe(true);

		hook = hookRuntime.render(() => usePanelOnlyDelete(false));
		expect(hook.offered).toBe(false);
		expect(hook.enabled).toBe(false);

		hook.recordError(preconditionError("Server unreachable"));
		hook = hookRuntime.render(() => usePanelOnlyDelete(false));
		expect(hook.offered).toBe(true);
		expect(hook.enabled).toBe(false);
		expect(hook.errorMessage).toBe("Server unreachable");
	});

	it("always starts unchecked on a hidden -> offered transition in reducePanelOnlyDeleteError", () => {
		const staleState = {
			offered: false,
			enabled: true,
			errorMessage: null,
		};
		const result = reducePanelOnlyDeleteError(
			staleState,
			preconditionError("Connection refused"),
		);
		expect(result.isPreconditionFailed).toBe(true);
		expect(result.state).toEqual({
			offered: true,
			enabled: false,
			errorMessage: "Connection refused",
		});
	});
});

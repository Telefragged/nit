import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as client from "../api/client";
import { useDocument } from "./useDocument";

const ROTATION_PLAN = 1;
const postUpdate = client.postDocumentUpdate;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function posts() {
  let end: () => void;
  const firstPostEnded = new Promise<void>((resolve) => {
    end = resolve;
  });
  const spy = vi
    .spyOn(client, "postDocumentUpdate")
    .mockImplementation(async (...args) => {
      await postUpdate(...args);
      end();
    });
  return { spy, firstPostEnded };
}

async function loaded() {
  const hook = renderHook(() => useDocument(ROTATION_PLAN));
  await act(async () => {
    await client.getDocumentSnapshot(ROTATION_PLAN);
  });
  const write = (more: string) => {
    act(() => {
      hook.result.current.edit((hook.result.current.text ?? "") + more);
    });
  };
  return { ...hook, write };
}

const stored = async () => (await client.getDocument(ROTATION_PLAN)).version;

test("the edits of one second go to the server in one post", async () => {
  const { spy, firstPostEnded } = posts();
  const { result, write } = await loaded();
  const before = await stored();
  write("a");
  vi.advanceTimersByTime(999);
  write("b");
  expect(spy).not.toHaveBeenCalled();
  expect(await stored()).toBe(before);

  vi.advanceTimersByTime(1);
  await act(() => firstPostEnded);
  expect(spy).toHaveBeenCalledTimes(1);
  expect(await stored()).toBe(result.current.version);
});

test("posted posts the edits that wait", async () => {
  const { spy } = posts();
  const { result, write } = await loaded();
  write("c");
  await act(() => result.current.posted());
  expect(await stored()).toBe(result.current.version);

  vi.advanceTimersByTime(1000);
  await act(() => result.current.posted());
  expect(spy).toHaveBeenCalledTimes(1);
});

test("the edits that wait go to the server when the page unmounts", async () => {
  const { firstPostEnded } = posts();
  const { result, write, unmount } = await loaded();
  write("d");
  const version = result.current.version;
  unmount();
  await firstPostEnded;
  expect(await stored()).toBe(version);
});

test("the edits that wait go to the server when the page closes", async () => {
  const { spy, firstPostEnded } = posts();
  const { result, write } = await loaded();
  write("e");
  window.dispatchEvent(new Event("pagehide"));
  expect(spy).toHaveBeenCalledWith(ROTATION_PLAN, expect.any(Uint8Array), true);
  await act(() => firstPostEnded);
  expect(await stored()).toBe(result.current.version);
});

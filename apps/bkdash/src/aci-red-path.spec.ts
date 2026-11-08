// TEMPORARY CI verification file (M0.10.2, PR #1 second run): this test must
// FAIL so the pull-request checks turn red. Build: revert
// "ci: deliberately failing test (M0.10.2 red-path check)" immediately after
// the red run is captured.
describe('CI red-path check (temporary)', () => {
  it('deliberately fails to prove CI reports failing tests', () => {
    expect(1).toBe(2);
  });
});

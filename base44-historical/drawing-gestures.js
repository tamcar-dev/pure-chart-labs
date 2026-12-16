(function (root) {
  function isDoubleTap(lastTap, x, y, time) {
    return Boolean(
      lastTap &&
      time - lastTap.time < 300 &&
      Math.hypot(x - lastTap.x, y - lastTap.y) < 24
    );
  }

  function drawingIdAt(pointHit, edgeHit, bodyHit) {
    return pointHit?.drawingId || edgeHit?.drawingId || bodyHit || null;
  }

  root.PureChartGestureHelpers = { isDoubleTap, drawingIdAt };
})(globalThis);

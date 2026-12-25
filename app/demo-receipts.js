// Simulated receipts for two simulated lessons. Same shape as a real
// /sign/translations response, but every id, time and word is invented;
// the matching demo/*.webm clips are test patterns with no signer.
(function (root, data) {
  if (typeof module === 'object' && module.exports) module.exports = data;
  else root.DEMO_RECEIPTS = data;
})(typeof self !== 'undefined' ? self : this, (function () {
  function receipt(id, lessonId, segments, seconds) {
    return {
      object: 'sign.translation',
      id,
      model: 'iris.5.glance',
      status: 'completed',
      language: 'en',
      sign_language: 'ase',
      created_at: 1797500000,
      started_at: 1797500001,
      completed_at: 1797500020,
      confidence: 0.5,
      error: null,
      metadata: { simulated: true, lesson_id: lessonId },
      caption_file: null,
      segments,
      text: segments.map((s) => s.text).join(' '),
      usage: { input_seconds: seconds },
    };
  }
  return {
    weather: receipt('slrtx_sim_weather', 'demo-weather', [
      { id: 'sim_w01', start: 0.4, end: 1.6, text: 'Hi everyone.' },
      { id: 'sim_w02', start: 2.0, end: 5.5, text: 'Today we practice weather signs.' },
      { id: 'sim_w03', start: 6.1, end: 9.0, text: 'Watch the hands and the face together.' },
      { id: 'sim_w04', start: 11.6, end: 14.2, text: 'First, rain.' },
      { id: 'sim_w05', start: 14.5, end: 15.8, text: 'Next,' },
      { id: 'sim_w06', start: 21.0, end: 31.5, text: 'snow, wind, sun, cloud, cold, hot, storm.' },
      { id: 'sim_w07', start: 34.0, end: 35.6, text: 'Again slowly.' },
      { id: 'sim_w08', start: 37.0, end: 38.8, text: 'That is the weather set.' },
    ], 40.0),
    numbers: receipt('slrtx_sim_numbers', 'demo-numbers', [
      { id: 'sim_n01', start: 0.5, end: 2.4, text: 'Numbers one to five.' },
      { id: 'sim_n02', start: 2.8, end: 8.6, text: 'One, two, three, four, five.' },
      { id: 'sim_n03', start: 9.0, end: 11.2, text: 'Palm faces you for these.' },
      { id: 'sim_n04', start: 14.6, end: 20.3, text: 'Six, seven, eight, nine, ten.' },
    ], 24.0),
  };
})());

// A recognizer that returns a word only if every stream was configured.
#include "../vendor/c-api.h"
#include <string.h>
#include <assert.h>

typedef SherpaOnnxOfflineStream Stream;
typedef SherpaOnnxOfflineRecognizer Model;
typedef SherpaOnnxOfflineRecognizerResult Result;
static int model, streams, options;

const Model *SherpaOnnxCreateOfflineRecognizer(const SherpaOnnxOfflineRecognizerConfig *c) {
    assert(!strcmp(c->decoding_method, "modified_beam_search"));
    assert(c->max_active_paths == 4 && c->hotwords_score == 2);
    assert(!strcmp(c->hotwords_file, "words"));
    return (const Model *)&model;
}
const Stream *SherpaOnnxCreateOfflineStream(const Model *m) {
    streams++;
    return (const Stream *)&streams;
}
void SherpaOnnxOfflineStreamSetOption(const Stream *s, const char *key, const char *value) {
    if (!strcmp(key, "length_reward") && !strcmp(value, "0.5")) options++;
}
void SherpaOnnxAcceptWaveformOffline(const Stream *s, int rate, const float *x, int n) {
    assert(rate == 16000 && n == 1 && x[0] == -0.5f);
}
void SherpaOnnxDecodeMultipleOfflineStreams(const Model *m, const Stream **s, int n) {
    assert(n == 2 && streams == options);
}
const Result *SherpaOnnxGetOfflineStreamResult(const Stream *s) {
    static Result result = {.text = "ok"};
    return streams == options ? &result : NULL;
}
void SherpaOnnxDestroyOfflineRecognizerResult(const Result *r) {}
void SherpaOnnxDestroyOfflineStream(const Stream *s) {}
void SherpaOnnxDestroyOfflineRecognizer(const Model *m) {}

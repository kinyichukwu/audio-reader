// Vision is expensive to initialize. Reuse it across pages of a scan.
// Each input frame starts with a big-endian 32-bit PNG byte count.
// Return one JSON line per page with PDF-style normalized lower-left boxes.
#import <Foundation/Foundation.h>
#import <Vision/Vision.h>
#import <arpa/inet.h>

static NSData *recognize(NSData *input, VNRecognizeTextRequest *request) {
    VNImageRequestHandler *handler = [[VNImageRequestHandler alloc] initWithData:input options:@{}];
    if (![handler performRequests:@[request] error:nil]) return nil;

    NSMutableArray *items = [NSMutableArray array];
    for (VNRecognizedTextObservation *line in request.results) {
        VNRecognizedText *candidate = [line topCandidates:1].firstObject;
        if (!candidate.string.length) continue;
        CGRect box = line.boundingBox;
        [items addObject:@{
            @"str": candidate.string,
            @"x": @(box.origin.x), @"y": @(box.origin.y),
            @"width": @(box.size.width), @"height": @(box.size.height)
        }];
    }
    return [NSJSONSerialization dataWithJSONObject:items options:0 error:nil];
}

int main(void) {
    @autoreleasepool {
        VNRecognizeTextRequest *request = [[VNRecognizeTextRequest alloc] init];
        request.recognitionLevel = VNRequestTextRecognitionLevelAccurate;
        request.usesLanguageCorrection = YES;
        if (@available(macOS 13.0, *)) {
            request.automaticallyDetectsLanguage = YES;
        }
        uint32_t length;
        while (fread(&length, sizeof(length), 1, stdin) == 1) {
            @autoreleasepool {
                length = ntohl(length);
                if (!length || length > 16 * 1024 * 1024) return 1;
                NSMutableData *input = [NSMutableData dataWithLength:length];
                if (fread(input.mutableBytes, 1, length, stdin) != length) return 1;
                NSData *json = recognize(input, request);
                if (json) fwrite(json.bytes, 1, json.length, stdout);
                else fputs("null", stdout);
                putchar('\n');
                fflush(stdout);
            }
        }
    }
    return 0;
}

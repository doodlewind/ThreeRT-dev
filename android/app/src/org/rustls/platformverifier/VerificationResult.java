package org.rustls.platformverifier;

/** What CertificateVerifier found. The crate reads both fields, and these are its codes. */
final class VerificationResult {
    static final int TRUSTED = 0, UNAVAILABLE = 1, OUT_OF_DATE = 2, NOT_TRUSTED = 3, UNREADABLE = 5;

    final int code;
    final String message;

    VerificationResult(int code, Exception why) {
        this.code = code;
        this.message = why == null ? null : why.toString();
    }
}

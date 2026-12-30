package org.rustls.platformverifier;

import android.content.Context;
import android.net.http.X509TrustManagerExtensions;
import java.io.ByteArrayInputStream;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.security.cert.CertificateException;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.Date;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;

/**
 * Which servers a game's own connections trust (threert-net, feature `transport`): those the system trusts, by the
 * check that its HttpsURLConnection makes. The crate rustls-platform-verifier calls this class by its name. The crate's
 * own is a Kotlin library for Gradle, and this build has neither. The server's name and its signature are checked in Rust.
 */
final class CertificateVerifier {
    private CertificateVerifier() {}

    /** Called on a connection's thread, with the server's certificate first. The system looks at its purpose too. */
    static VerificationResult verifyCertificateChain(Context app, String server, String keyExchange, String[] purposes,
                                                     byte[] revocation, long time, byte[][] chain) {
        X509Certificate[] certificates = new X509Certificate[chain.length];
        try {
            CertificateFactory factory = CertificateFactory.getInstance("X.509");
            for (int i = 0; i < chain.length; i++) {
                certificates[i] = (X509Certificate) factory.generateCertificate(new ByteArrayInputStream(chain[i]));
            }
        } catch (CertificateException e) {
            return new VerificationResult(VerificationResult.UNREADABLE, e);
        }
        try {
            certificates[0].checkValidity(new Date(time));
        } catch (CertificateException e) {
            return new VerificationResult(VerificationResult.OUT_OF_DATE, e);
        }
        X509TrustManagerExtensions system;
        try {
            TrustManagerFactory managers = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
            managers.init((KeyStore) null);
            system = new X509TrustManagerExtensions((X509TrustManager) managers.getTrustManagers()[0]);
        } catch (GeneralSecurityException e) {
            return new VerificationResult(VerificationResult.UNAVAILABLE, e);
        }
        try {
            system.checkServerTrusted(certificates, keyExchange, server);
        } catch (CertificateException e) {
            return new VerificationResult(VerificationResult.NOT_TRUSTED, e);
        }
        return new VerificationResult(VerificationResult.TRUSTED, null);
    }
}

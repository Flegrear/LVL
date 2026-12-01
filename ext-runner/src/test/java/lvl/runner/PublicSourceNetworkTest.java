package lvl.runner;

import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.io.IOException;

// Standalone, deterministic smoke test: all forbidden socket attempts must
// fail in the guard before any network I/O. No public host is contacted.
public final class PublicSourceNetworkTest {
    public static void main(String[] args) throws Exception {
        String[] denied = {"0.0.0.0", "127.0.0.1", "10.1.2.3", "172.16.0.1",
            "192.168.1.1", "169.254.169.254", "100.64.0.1", "224.0.0.1",
            "192.0.2.1", "198.18.0.1", "203.0.113.1", "::1", "::ffff:127.0.0.1",
            "::ffff:a00:1", "fc00::1", "fe80::1", "2002:7f00:1::", "2001::1",
            "64:ff9b::7f00:1", "2001:db8::1"};
        for (String literal : denied) {
            InetAddress address = InetAddress.getByName(literal);
            if (PublicSourceNetwork.isPublic(address)) throw new AssertionError("Allowed " + literal);
            try (Socket socket = PublicSourceNetwork.socketFactory().createSocket()) {
                try {
                    socket.connect(new InetSocketAddress(address, 80), 100);
                    throw new AssertionError("Connected to " + literal);
                } catch (IOException expected) {
                    if (!expected.getMessage().contains("Non-public source socket")) throw expected;
                }
            }
        }
        for (String literal : new String[] {"8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"}) {
            if (!PublicSourceNetwork.isPublic(InetAddress.getByName(literal)))
                throw new AssertionError("Rejected public " + literal);
        }
        try (Socket socket = PublicSourceNetwork.socketFactory().createSocket()) {
            try {
                socket.connect(InetSocketAddress.createUnresolved("example.invalid", 443), 100);
                throw new AssertionError("Unresolved destination accepted");
            } catch (IOException expected) {
                if (!expected.getMessage().contains("Non-public source socket")) throw expected;
            }
        }
        for (String host : new String[] {"localhost", "localhost.", "example.local", "x.internal"}) {
            try { PublicSourceNetwork.lookup(host); throw new AssertionError("Allowed local name " + host); }
            catch (java.net.UnknownHostException expected) {}
        }
        InetAddress localV4=InetAddress.getByName("8.8.8.8");
        InetAddress localV6=InetAddress.getByName("2606:4700:4700::1");
        if (!PublicSourceNetwork.onSubnet(InetAddress.getByName("8.8.8.9"), localV4, 24)
            || !PublicSourceNetwork.onSubnet(InetAddress.getByName("::ffff:8.8.8.9"), localV4, 24)
            || !PublicSourceNetwork.onSubnet(InetAddress.getByName("2606:4700:4700::99"), localV6, 64)
            || PublicSourceNetwork.onSubnet(InetAddress.getByName("1.1.1.1"), localV4, 24)
            || PublicSourceNetwork.onSubnet(InetAddress.getByName("2606:4700:4701::1"), localV6, 64)
            || PublicSourceNetwork.onSubnet(InetAddress.getByName("1.1.1.1"), localV4, 0))
            throw new AssertionError("Public on-link subnet boundary");
        System.out.println("Public-source network policy: 20 denied address/socket pairs, 3 public addresses, unresolved and local names passed");
    }
}

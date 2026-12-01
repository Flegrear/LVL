package lvl.runner;

import java.io.IOException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.Proxy;
import java.net.Socket;
import java.net.SocketAddress;
import java.net.UnknownHostException;
import java.util.ArrayList;
import java.util.Enumeration;
import java.util.List;
import java.util.Locale;
import javax.net.SocketFactory;

/**
 * Public-address policy for the runner's shared HTTP client. DNS admission
 * and the actual socket destination are checked independently. This protects
 * ordinary requests and redirects made by the shared client, not arbitrary
 * executable extension code that deliberately replaces the client.
 */
public final class PublicSourceNetwork {
    private PublicSourceNetwork() {}

    private static boolean publicV4(int a, int b, int c, int d) {
        return !(a == 0 || a == 10 || a == 127 || (a == 100 && b >= 64 && b <= 127)
            || (a == 169 && b == 254) || (a == 172 && b >= 16 && b <= 31)
            || (a == 192 && b == 168)
            || (a == 192 && b == 0 && (c == 2 || (c == 0 && d != 9 && d != 10)))
            || (a == 192 && b == 88 && c == 99)
            || (a == 198 && (b == 18 || b == 19 || (b == 51 && c == 100)))
            || (a == 203 && b == 0 && c == 113) || a >= 224);
    }

    public static boolean isPublic(InetAddress address) {
        if (address == null || address.isAnyLocalAddress() || address.isLoopbackAddress()
            || address.isLinkLocalAddress() || address.isSiteLocalAddress() || address.isMulticastAddress()) return false;
        byte[] raw = address.getAddress();
        int[] b = new int[raw.length];
        for (int i = 0; i < raw.length; i++) b[i] = raw[i] & 255;
        if (b.length == 4) return publicV4(b[0], b[1], b[2], b[3]);
        if (b.length != 16 || address.getHostAddress().contains("%")) return false;
        boolean zeroPrefix = true;
        for (int i = 0; i < 10; i++) zeroPrefix &= b[i] == 0;
        if (zeroPrefix && ((b[10] == 255 && b[11] == 255) || (b[10] == 0 && b[11] == 0)))
            return publicV4(b[12], b[13], b[14], b[15]);
        int first = (b[0] << 8) | b[1], second = (b[2] << 8) | b[3];
        if ((first & 0xe000) != 0x2000 || first == 0x2002) return false;
        return first != 0x2001 || !(second == 0 || second == 2 || second == 0xdb8
            || (second & 0xfff0) == 0x10 || (second & 0xfff0) == 0x20);
    }

    private static byte[] comparable(InetAddress address) {
        byte[] raw = address.getAddress();
        if (raw.length != 16) return raw;
        boolean zeroPrefix = true;
        for (int i = 0; i < 10; i++) zeroPrefix &= raw[i] == 0;
        if (zeroPrefix && ((raw[10] == (byte)255 && raw[11] == (byte)255)
            || (raw[10] == 0 && raw[11] == 0))) {
            return java.util.Arrays.copyOfRange(raw, 12, 16);
        }
        return raw;
    }

    public static boolean onSubnet(InetAddress target, InetAddress local, int prefix) {
        byte[] a = comparable(target), b = comparable(local);
        if (a.length != b.length || prefix <= 0 || prefix > a.length * 8) return false;
        for (int i = 0; prefix > 0; i++, prefix -= 8) {
            int mask = (255 << Math.max(0, 8 - prefix)) & 255;
            if ((a[i] & mask) != (b[i] & mask)) return false;
        }
        return true;
    }

    private static List<InterfaceAddress> localSubnets() throws IOException {
        List<InterfaceAddress> result = new ArrayList<>();
        Enumeration<NetworkInterface> interfaces = NetworkInterface.getNetworkInterfaces();
        if (interfaces == null) return result;
        while (interfaces.hasMoreElements()) result.addAll(interfaces.nextElement().getInterfaceAddresses());
        return result;
    }

    private static boolean allowed(InetAddress target, List<InterfaceAddress> local) {
        if (!isPublic(target)) return false;
        for (InterfaceAddress entry : local) {
            InetAddress address = entry.getAddress();
            if (address == null) continue;
            int prefix = entry.getNetworkPrefixLength();
            if (java.util.Arrays.equals(comparable(target), comparable(address))
                || onSubnet(target, address, prefix)) return false;
        }
        return true;
    }

    public static List<InetAddress> lookup(String host) throws UnknownHostException {
        String name = host.toLowerCase(Locale.ROOT).replaceAll("\\.+$", "");
        if (name.isEmpty() || name.equals("localhost") || name.endsWith(".localhost")
            || name.endsWith(".local") || name.endsWith(".internal") || name.endsWith(".lan")
            || name.endsWith(".home.arpa") || name.contains("%"))
            throw new UnknownHostException("Local source addresses are not allowed");
        List<InetAddress> result = new ArrayList<>();
        try {
            List<InterfaceAddress> local = localSubnets();
            for (InetAddress address : InetAddress.getAllByName(host)) if (allowed(address, local)) result.add(address);
        } catch (IOException error) {
            if (error instanceof UnknownHostException unknown) throw unknown;
            UnknownHostException denied = new UnknownHostException("Cannot establish source network policy");
            denied.initCause(error);
            throw denied;
        }
        if (result.isEmpty()) throw new UnknownHostException("The source resolved to a non-public address");
        return List.copyOf(result);
    }

    // No implicit SOCKS/system proxy or unresolved address may reach connect().
    // OkHttp uses createSocket() for the raw connection, including TLS and
    // redirected requests. All overloads enforce the same destination rule.
    private static final class CheckedSocket extends Socket {
        CheckedSocket() { super(Proxy.NO_PROXY); }
        @Override public void connect(SocketAddress endpoint, int timeout) throws IOException {
            if (!(endpoint instanceof InetSocketAddress target) || target.isUnresolved()
                || !isPublic(target.getAddress()) || !allowed(target.getAddress(), localSubnets()))
                throw new IOException("Non-public source socket destination refused");
            super.connect(target, timeout);
        }
        @Override public void connect(SocketAddress endpoint) throws IOException { connect(endpoint, 0); }
    }

    public static SocketFactory socketFactory() {
        return new SocketFactory() {
            @Override public Socket createSocket() { return new CheckedSocket(); }
            private Socket open(InetAddress remote, int port, InetAddress local, int localPort) throws IOException {
                Socket socket = createSocket();
                try {
                    if (local != null) socket.bind(new InetSocketAddress(local, localPort));
                    socket.connect(new InetSocketAddress(remote, port), 30_000);
                    return socket;
                } catch (IOException | RuntimeException error) {
                    try { socket.close(); } catch (IOException ignored) {}
                    throw error;
                }
            }
            @Override public Socket createSocket(String host, int port) throws IOException {
                return open(lookup(host).get(0), port, null, 0);
            }
            @Override public Socket createSocket(String host, int port, InetAddress local, int localPort) throws IOException {
                return open(lookup(host).get(0), port, local, localPort);
            }
            @Override public Socket createSocket(InetAddress host, int port) throws IOException {
                return open(host, port, null, 0);
            }
            @Override public Socket createSocket(InetAddress host, int port, InetAddress local, int localPort) throws IOException {
                return open(host, port, local, localPort);
            }
        };
    }
}

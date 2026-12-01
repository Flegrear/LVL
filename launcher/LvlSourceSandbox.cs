// Windows 10+ source verification process owner. No elevation, firewall
// exemptions, normal browser profile, native bridge or DevTools TCP port.
// The AppContainer has ZERO capabilities. Its only external channel is a
// named pipe to an authenticated, public-only gateway owned by LVL.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Collections.Generic;

internal static class LvlSourceSandbox {
    const int MaxTunnels=12, MaxFrame=56*1024*1024;
    [StructLayout(LayoutKind.Sequential)] struct SecurityCaps { public IntPtr Sid,Capabilities; public uint Count,Reserved; }
    [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct Startup {
        public uint cb; public string reserved,desktop,title;
        public uint x,y,xSize,ySize,xChars,yChars,fill,flags;
        public ushort show,reserved2; public IntPtr reservedPtr,stdin,stdout,stderr;
    }
    [StructLayout(LayoutKind.Sequential)] struct StartupEx { public Startup StartupInfo; public IntPtr Attributes; }
    [StructLayout(LayoutKind.Sequential)] struct ProcInfo { public IntPtr Process,Thread; public uint Pid,Tid; }
    [StructLayout(LayoutKind.Sequential)] struct BasicJob {
        public long perProcessTime,perJobTime; public uint flags; public UIntPtr minWorkingSet,maxWorkingSet;
        public uint activeProcessLimit; public UIntPtr affinity; public uint priority,scheduling;
    }
    [StructLayout(LayoutKind.Sequential)] struct ExtendedJob {
        public BasicJob Basic; public ulong readOperations,writeOperations,otherOperations,readBytes,writeBytes,otherBytes;
        public UIntPtr processMemory,jobMemory,peakProcessMemory,peakJobMemory;
    }
    [DllImport("userenv.dll",CharSet=CharSet.Unicode)] static extern int CreateAppContainerProfile(string name,string display,string description,IntPtr caps,uint count,out IntPtr sid);
    [DllImport("userenv.dll",CharSet=CharSet.Unicode)] static extern int DeleteAppContainerProfile(string name);
    [DllImport("userenv.dll",CharSet=CharSet.Unicode)] static extern int GetAppContainerFolderPath(string sid,out IntPtr folder);
    [DllImport("ole32.dll")] static extern void CoTaskMemFree(IntPtr memory);
    [DllImport("advapi32.dll")] static extern IntPtr FreeSid(IntPtr sid);
    [DllImport("advapi32.dll",SetLastError=true)] static extern bool OpenProcessToken(IntPtr process,uint access,out IntPtr token);
    [DllImport("advapi32.dll",SetLastError=true)] static extern bool GetTokenInformation(IntPtr token,int kind,IntPtr buffer,int size,out int returned);
    [DllImport("advapi32.dll")] static extern bool EqualSid(IntPtr a,IntPtr b);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list,int count,int flags,ref IntPtr size);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list,uint flags,IntPtr attribute,IntPtr value,IntPtr size,IntPtr previous,IntPtr returned);
    [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateProcessW(string app,StringBuilder command,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr environment,string cwd,ref StartupEx startup,out ProcInfo process);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll",SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle,uint ms);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process,out uint code);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool TerminateProcess(IntPtr handle,uint code);
    [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr security,string name);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int kind,IntPtr info,uint size);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool TerminateJobObject(IntPtr job,uint exitCode);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job,int kind,IntPtr buffer,uint size,out uint returned);
    [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr OpenProcess(uint access,bool inherit,uint pid);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool IsProcessInJob(IntPtr process,IntPtr job,out bool assigned);
    [DllImport("kernel32.dll",SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetNamedPipeClientProcessId(IntPtr pipe,out uint pid);

    static IntPtr TokenBuffer(IntPtr token,int kind) {
        int size;GetTokenInformation(token,kind,IntPtr.Zero,0,out size);
        if(size<4)throw new Win32Exception();
        IntPtr buffer=Marshal.AllocHGlobal(size);
        if(GetTokenInformation(token,kind,buffer,size,out size))return buffer;
        Marshal.FreeHGlobal(buffer);throw new Win32Exception();
    }
    static bool IsRestricted(IntPtr process,IntPtr expectedSid) {
        IntPtr token;
        if(!OpenProcessToken(process,8,out token))return false;
        try {
            IntPtr app=TokenBuffer(token,29),caps=IntPtr.Zero,sid=IntPtr.Zero;
            try {
                caps=TokenBuffer(token,30);
                if(Marshal.ReadInt32(app)!=1 || Marshal.ReadInt32(caps)!=0)return false;
                if(expectedSid==IntPtr.Zero)return true;
                sid=TokenBuffer(token,31);
                return EqualSid(Marshal.ReadIntPtr(sid),expectedSid);
            } finally {
                Marshal.FreeHGlobal(app);if(caps!=IntPtr.Zero)Marshal.FreeHGlobal(caps);if(sid!=IntPtr.Zero)Marshal.FreeHGlobal(sid);
            }
        } finally {CloseHandle(token);}
    }
    static IntPtr NewJob() {
        IntPtr job=CreateJobObject(IntPtr.Zero,null);
        if(job==IntPtr.Zero)throw new Win32Exception();
        var value=new ExtendedJob{Basic=new BasicJob{flags=0x2000}};
        IntPtr info=Marshal.AllocHGlobal(Marshal.SizeOf(value));
        try {
            Marshal.StructureToPtr(value,info,false);
            if(!SetInformationJobObject(job,9,info,(uint)Marshal.SizeOf(value)))throw new Win32Exception();
            return job;
        } catch {CloseHandle(job);throw;} finally {Marshal.FreeHGlobal(info);}
    }
    static uint[] JobProcesses(IntPtr job) {
        const int capacity=256;
        int size=8+IntPtr.Size*capacity;
        IntPtr buffer=Marshal.AllocHGlobal(size);
        try {
            uint returned;
            if(!QueryInformationJobObject(job,3,buffer,(uint)size,out returned))throw new Win32Exception();
            int assigned=Marshal.ReadInt32(buffer),count=Marshal.ReadInt32(buffer,4);
            if(count<0||count>capacity||assigned!=count)throw new Exception("Incomplete job process inventory");
            var pids=new uint[count];
            for(int i=0;i<count;i++)pids[i]=checked((uint)Marshal.ReadIntPtr(buffer,8+i*IntPtr.Size).ToInt64());
            return pids;
        }finally{Marshal.FreeHGlobal(buffer);}
    }
    static bool VerifyJobProcess(IntPtr job,uint pid,IntPtr expectedSid) {
        IntPtr process=OpenProcess(0x1000,false,pid);
        if(process==IntPtr.Zero)return false;
        try {
            bool member;
            return IsProcessInJob(process,job,out member)&&member&&IsRestricted(process,expectedSid);
        }finally{CloseHandle(process);}
    }
    static byte[] ReadWitnessBytes(Stream pipe,int length,Stopwatch deadline) {
        var bytes=new byte[length];
        int offset=0;
        while(offset<length) {
            int remaining=18000-(int)deadline.ElapsedMilliseconds;
            if(remaining<=0)throw new TimeoutException("WebView witness timed out");
            var read=pipe.ReadAsync(bytes,offset,length-offset);
            if(!read.Wait(remaining)){
                pipe.Dispose();
                throw new TimeoutException("WebView witness timed out");
            }
            int count=read.GetAwaiter().GetResult();
            if(count==0)throw new EndOfStreamException();
            offset+=count;
        }
        return bytes;
    }
    static void VerifyWebViewProcesses(Stream pipe,IntPtr job,IntPtr sid,Action admitted,Stopwatch deadline,bool log=true) {
        // The trusted worker reports the runtime's own process inventory
        // before navigation and again after the controlled page has loaded.
        // The owner independently verifies native job membership and tokens.
        var header=ReadWitnessBytes(pipe,8,deadline);
        int browser=BitConverter.ToInt32(header,0),count=BitConverter.ToInt32(header,4);
        if(browser<=0||count<1||count>128)throw new Exception("Invalid WebView process inventory");
        var pids=new HashSet<uint>();
        var inventory=ReadWitnessBytes(pipe,count*4,deadline);
        for(int i=0;i<count;i++){
            int pid=BitConverter.ToInt32(inventory,i*4);
            if(pid<=0)throw new Exception("Invalid WebView process identity");
            pids.Add((uint)pid);
        }
        if(!pids.Contains((uint)browser)||!VerifyJobProcess(job,(uint)browser,sid))
            throw new Exception("WebView browser token or job membership not proven");
        foreach(uint pid in pids)if(!VerifyJobProcess(job,pid,IntPtr.Zero))
            throw new Exception("WebView descendant token or job membership not proven: "+pid);
        var owned=JobProcesses(job);
        foreach(uint pid in owned)if(!VerifyJobProcess(job,pid,IntPtr.Zero))
            throw new Exception("Job member token not proven: "+pid);
        if(log)Console.Error.WriteLine("Verified WebView process inventory: "+pids.Count+" runtime processes; "+owned.Length+" job members");
        admitted();
        pipe.WriteByte(1);pipe.Flush();
    }
    static bool RetireJob(IntPtr job) {
        // Kill-on-close is still the crash fence. On an orderly close keep
        // the handle until all descendants have actually left the job.
        if(!TerminateJobObject(job,0))return false;
        var watch=Stopwatch.StartNew();
        do {
            try{if(JobProcesses(job).Length==0)return true;}catch{}
            Thread.Sleep(50);
        }while(watch.ElapsedMilliseconds<3000);
        return false;
    }
    static string Quote(string value) {
        if(value.IndexOfAny(new[]{'\r','\n','"','\0'})>=0)throw new ArgumentException("Invalid native argument");
        return "\""+value+"\"";
    }
    static IntPtr RestrictedEnvironment(string root) {
        string windows=Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        var values=new SortedDictionary<string,string>(StringComparer.OrdinalIgnoreCase);
        values["SystemRoot"]=windows;values["WINDIR"]=windows;values["PATH"]=Path.Combine(windows,"System32");
        values["TEMP"]=root;values["TMP"]=root;values["LOCALAPPDATA"]=root;values["APPDATA"]=root;values["USERPROFILE"]=root;
        var block=new StringBuilder();
        foreach(var entry in values)block.Append(entry.Key).Append('=').Append(entry.Value).Append('\0');
        block.Append('\0');
        return Marshal.StringToHGlobalUni(block.ToString());
    }
    static ProcInfo StartRestricted(string exe,string args,IntPtr sid,IntPtr job,string root,IntPtr[] handles) {
        IntPtr size=IntPtr.Zero,list=IntPtr.Zero,caps=IntPtr.Zero,handleList=IntPtr.Zero,environment=IntPtr.Zero;
        bool initialized=false,success=false;
        ProcInfo proc=new ProcInfo();
        try {
            int count=handles.Length==0?1:2;
            InitializeProcThreadAttributeList(IntPtr.Zero,count,0,ref size);
            if(size==IntPtr.Zero)throw new Win32Exception();
            list=Marshal.AllocHGlobal(size);
            if(!InitializeProcThreadAttributeList(list,count,0,ref size))throw new Win32Exception();
            initialized=true;
            var value=new SecurityCaps{Sid=sid,Capabilities=IntPtr.Zero,Count=0};
            caps=Marshal.AllocHGlobal(Marshal.SizeOf(value));Marshal.StructureToPtr(value,caps,false);
            if(!UpdateProcThreadAttribute(list,0,new IntPtr(0x20009),caps,new IntPtr(Marshal.SizeOf(value)),IntPtr.Zero,IntPtr.Zero))throw new Win32Exception();
            if(handles.Length>0) {
                handleList=Marshal.AllocHGlobal(IntPtr.Size*handles.Length);
                for(int i=0;i<handles.Length;i++)Marshal.WriteIntPtr(handleList,i*IntPtr.Size,handles[i]);
                if(!UpdateProcThreadAttribute(list,0,new IntPtr(0x20002),handleList,new IntPtr(IntPtr.Size*handles.Length),IntPtr.Zero,IntPtr.Zero))throw new Win32Exception();
            }
            environment=RestrictedEnvironment(root);
            var startup=new StartupEx{StartupInfo=new Startup{cb=(uint)Marshal.SizeOf(typeof(StartupEx))},Attributes=list};
            // Suspended until the native token and kill-on-close job are proven.
            if(!CreateProcessW(exe,new StringBuilder(Quote(exe)+" "+args),IntPtr.Zero,IntPtr.Zero,handles.Length>0,
                0x08080404,environment,root,ref startup,out proc))throw new Win32Exception();
            if(!IsRestricted(proc.Process,sid))throw new Exception("AppContainer token not established");
            if(!AssignProcessToJobObject(job,proc.Process))throw new Win32Exception();
            if(ResumeThread(proc.Thread)==0xffffffff)throw new Win32Exception();
            success=true;return proc;
        } finally {
            if(!success&&proc.Process!=IntPtr.Zero){TerminateProcess(proc.Process,255);CloseHandle(proc.Process);}
            if(proc.Thread!=IntPtr.Zero)CloseHandle(proc.Thread);
            if(initialized)DeleteProcThreadAttributeList(list);
            foreach(var ptr in new[]{list,caps,handleList,environment})if(ptr!=IntPtr.Zero)Marshal.FreeHGlobal(ptr);
        }
    }
    static PipeSecurity PipeAcl(SecurityIdentifier sid) {
        var security=new PipeSecurity();
        security.AddAccessRule(new PipeAccessRule(WindowsIdentity.GetCurrent().User,PipeAccessRights.FullControl,AccessControlType.Allow));
        security.AddAccessRule(new PipeAccessRule(sid,PipeAccessRights.ReadWrite,AccessControlType.Allow));
        return security;
    }
    static NamedPipeServerStream NewPipe(string name,PipeSecurity acl,int instances) {
        return new NamedPipeServerStream(name,PipeDirection.InOut,instances,PipeTransmissionMode.Byte,PipeOptions.Asynchronous,16384,16384,acl);
    }
    static bool IsRelayClient(NamedPipeServerStream pipe,uint expected) {
        uint actual;
        return GetNamedPipeClientProcessId(pipe.SafePipeHandle.DangerousGetHandle(),out actual)&&actual==expected;
    }
    static async Task Bridge(Stream a,Stream b) {
        // Stream in both directions; no full-page or tunnel-sized allocation.
        var left=a.CopyToAsync(b,16384);var right=b.CopyToAsync(a,16384);
        await Task.WhenAny(left,right);
        try{a.Dispose();}catch{}try{b.Dispose();}catch{}
        try{await Task.WhenAll(left,right);}catch{}
    }
    static async Task<string> ReadConnect(Stream stream) {
        byte[] data=new byte[8192];int size=0;
        while(size<data.Length) {
            int prior=size;
            int count=await stream.ReadAsync(data,size,data.Length-size);
            if(count==0)throw new EndOfStreamException();
            size+=count;
            for(int i=Math.Max(3,prior);i<size;i++)if(data[i-3]==13&&data[i-2]==10&&data[i-1]==13&&data[i]==10) {
                if(i!=size-1)throw new Exception("Unexpected pipelined CONNECT bytes");
                string text=Encoding.ASCII.GetString(data,0,i+1);
                string first=text.Substring(0,text.IndexOf("\r\n",StringComparison.Ordinal));
                var match=Regex.Match(first,@"\ACONNECT ((?:\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+):443) HTTP/1\.[01]\z");
                if(!match.Success||match.Groups[1].Value.Length>320)throw new Exception("Unapproved CONNECT destination");
                return match.Groups[1].Value;
            }
        }
        throw new Exception("CONNECT headers exceed limit");
    }
    static async Task BrokerConnection(NamedPipeServerStream pipe,int port,string password) {
        using(var client=new TcpClient(AddressFamily.InterNetwork)) {
            var header=ReadConnect(pipe);
            if(await Task.WhenAny(header,Task.Delay(5000))!=header) {
                pipe.Dispose();
                try{await header;}catch{}
                return;
            }
            string target=await header;
            await client.ConnectAsync(IPAddress.Loopback,port);
            client.NoDelay=true;
            var stream=client.GetStream();
            string auth=Convert.ToBase64String(Encoding.ASCII.GetBytes("lvl:"+password));
            byte[] request=Encoding.ASCII.GetBytes("CONNECT "+target+" HTTP/1.1\r\nHost: "+target+"\r\nProxy-Authorization: Basic "+auth+"\r\n\r\n");
            await stream.WriteAsync(request,0,request.Length);
            await Bridge(pipe,stream);
        }
    }
    static async Task BrokerLoop(string name,PipeSecurity acl,uint relayPid,int port,string password,CancellationToken stop,Func<bool> admitted) {
        while(!stop.IsCancellationRequested) {
            using(var pipe=NewPipe(name,acl,MaxTunnels))
            using(stop.Register(()=>{try{pipe.Dispose();}catch{}})) {
                try {
                    await Task.Factory.FromAsync(pipe.BeginWaitForConnection,pipe.EndWaitForConnection,null);
                    if(stop.IsCancellationRequested||!IsRelayClient(pipe,relayPid)||!admitted())continue;
                    await BrokerConnection(pipe,port,password);
                } catch {if(stop.IsCancellationRequested)return;}
            }
        }
    }
    static async Task RelayConnection(TcpClient client,string dataPipe) {
        using(client)
        using(var pipe=new NamedPipeClientStream(".",dataPipe,PipeDirection.InOut,PipeOptions.Asynchronous)) {
            try {
                client.NoDelay=true;
                pipe.Connect(3000);
                await Bridge(client.GetStream(),pipe);
            } catch {}
        }
    }
    static int Relay(string controlName,string dataName) {
        if(!IsRestricted(GetCurrentProcess(),IntPtr.Zero))return 2;
        var listener=new TcpListener(IPAddress.Loopback,0);
        var capacity=new SemaphoreSlim(MaxTunnels);
        listener.Start(MaxTunnels);
        try {
            using(var control=new NamedPipeClientStream(".",controlName,PipeDirection.Out)) {
                control.Connect(5000);
                byte[] bytes=BitConverter.GetBytes(((IPEndPoint)listener.LocalEndpoint).Port);
                control.Write(bytes,0,bytes.Length);control.Flush();
            }
            while(true) {
                capacity.Wait();
                TcpClient client=listener.AcceptTcpClient();
                var task=RelayConnection(client,dataName);
                task.ContinueWith(_=>capacity.Release(),TaskScheduler.Default);
            }
        } finally {listener.Stop();}
    }
    static int PipeProbe(string read,string write) {
        if(!IsRestricted(GetCurrentProcess(),IntPtr.Zero))return 2;
        using(var input=new AnonymousPipeClientStream(PipeDirection.In,read))
        using(var output=new AnonymousPipeClientStream(PipeDirection.Out,write)) {
            int value=input.ReadByte();
            if(value!=71)return 3;
            output.WriteByte(72);output.Flush();
            return 0;
        }
    }
    // Diagnostic only: a real TLS request from the restricted peer through
    // its relay. Standard TLS certificate and hostname checks remain on.
    static int RelayProbe(string port) {
        if(!IsRestricted(GetCurrentProcess(),IntPtr.Zero))return 2;
        using(var client=new TcpClient(AddressFamily.InterNetwork)) {
            client.Connect(IPAddress.Loopback,Int32.Parse(port));
            client.ReceiveTimeout=8000;client.SendTimeout=8000;
            using(var stream=client.GetStream()) {
                byte[] request=Encoding.ASCII.GetBytes("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n");
                stream.Write(request,0,request.Length);
                var header=new StringBuilder();
                while(header.Length<8192) {
                    int next=stream.ReadByte();if(next<0)return 3;
                    header.Append((char)next);
                    if(header.ToString().EndsWith("\r\n\r\n",StringComparison.Ordinal))break;
                }
                if(!header.ToString().StartsWith("HTTP/1.1 200 ",StringComparison.Ordinal))return 4;
                using(var tls=new System.Net.Security.SslStream(stream,false)) {
                    tls.AuthenticateAsClient("example.com");
                    byte[] get=Encoding.ASCII.GetBytes("GET / HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n");
                    tls.Write(get,0,get.Length);tls.Flush();
                    byte[] buffer=new byte[8192];int length=0;
                    while(length<buffer.Length) {
                        int n=tls.Read(buffer,length,buffer.Length-length);if(n==0)break;length+=n;
                    }
                    var reply=Encoding.ASCII.GetString(buffer,0,length);
                    return reply.StartsWith("HTTP/1.1 200",StringComparison.Ordinal)&&reply.Contains("Example Domain")?0:5;
                }
            }
        }
    }
    static string BrowserPath(string encoded) {
        string file=Path.GetFullPath(Encoding.UTF8.GetString(Convert.FromBase64String(encoded)));
        foreach(string root in new[]{Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86)}) {
            if(String.IsNullOrEmpty(root))continue;
            foreach(string relative in new[]{@"Microsoft\Edge\Application\msedge.exe",@"Google\Chrome\Application\chrome.exe",@"BraveSoftware\Brave-Browser\Application\brave.exe"})
                if(String.Equals(file,Path.Combine(root,relative),StringComparison.OrdinalIgnoreCase)&&File.Exists(file))return file;
        }
        throw new Exception("A supported installed browser is required");
    }
    static async Task ForwardCommands(Stream browser,bool diagnostic) {
        string line;
        while((line=await Console.In.ReadLineAsync())!=null) {
            if(line=="STOP")return;
            if(line.Length>MaxFrame||!line.StartsWith("{")||line.IndexOf('\0')>=0)throw new Exception("Invalid browser command");
            byte[] bytes=Encoding.UTF8.GetBytes(line+"\0");
            await browser.WriteAsync(bytes,0,bytes.Length);await browser.FlushAsync();
            if(diagnostic)Console.Error.WriteLine("Browser command written ("+bytes.Length+" bytes)");
        }
    }
    static async Task ForwardReplies(Stream browser,bool diagnostic) {
        byte[] buffer=new byte[32768];
        using(var frame=new MemoryStream())while(true) {
            int count=await browser.ReadAsync(buffer,0,buffer.Length);
            if(count==0)return;
            if(diagnostic)Console.Error.WriteLine("Browser reply received ("+count+" bytes)");
            int start=0;
            for(int i=0;i<count;i++)if(buffer[i]==0){
                frame.Write(buffer,start,i-start);
                if(frame.Length>MaxFrame)throw new Exception("Browser frame exceeds limit");
                string line=Encoding.UTF8.GetString(frame.GetBuffer(),0,(int)frame.Length);
                if(line.IndexOfAny(new[]{'\r','\n'})>=0)throw new Exception("Malformed browser frame");
                Console.WriteLine(line);Console.Out.Flush();frame.SetLength(0);start=i+1;
            }
            frame.Write(buffer,start,count-start);
            if(frame.Length>MaxFrame)throw new Exception("Browser frame exceeds limit");
        }
    }
    // Bounded response-only IPC from the exact restricted WebView worker.
    // These frames are data for Node, never commands for the native owner.
    static void ForwardSourceReplies(Stream pipe) {
        using(var reader=new StreamReader(pipe,new UTF8Encoding(false,true),false,8192,true)) {
            var line=new StringBuilder();
            while(true) {
                int ch=reader.Read();
                if(ch<0){if(line.Length!=0)throw new EndOfStreamException();return;}
                if(ch=='\n') {
                    if(line.Length==0||line[0]!='{')throw new Exception("Invalid source reply");
                    Console.WriteLine(line.ToString());Console.Out.Flush();line.Length=0;
                } else {
                    if(ch=='\r'||line.Length>=6*1024*1024)throw new Exception("Source reply exceeded its limit");
                    line.Append((char)ch);
                }
            }
        }
    }
    static int Owner() {
        // Only trusted LVL supplies this configuration via stdin. Never put
        // the gateway password in arguments, inherited environment or logs.
        int port;
        if(!Int32.TryParse(Console.ReadLine(),out port)||port<1||port>65535)throw new Exception("Invalid gateway port");
        string password=Console.ReadLine();
        if(password==null||!Regex.IsMatch(password,@"\A[0-9a-f]{64}\z"))throw new Exception("Invalid gateway credential");
        string browserInput=Console.ReadLine();
        string mode=Console.ReadLine();
        bool session=mode=="webview-session"||mode=="webview-session-probe";
        bool manual=session||mode=="webview-check"||mode=="webview-check-probe";
        if(!manual&&mode!="visible"&&mode!="headless"&&mode!="relay-probe"&&mode!="webview-probe")throw new Exception("Invalid browser mode");
        string browser=manual?null:BrowserPath(browserInput);
        bool diagnostic=mode!="visible"&&mode!="webview-check"&&mode!="webview-session";
        string target=null;
        int canaryPort=0;
        if(manual) {
            string encoded=Console.ReadLine();
            if(encoded==null||encoded.Length>2048)throw new Exception("Invalid source origin");
            Uri uri;
            if(!Uri.TryCreate(Encoding.UTF8.GetString(Convert.FromBase64String(encoded)),UriKind.Absolute,out uri)
                ||uri.Scheme!="https"||uri.Port!=443||uri.UserInfo.Length!=0||uri.AbsolutePath!="/"||uri.Query.Length!=0||uri.Fragment.Length!=0
                ||uri.HostNameType!=UriHostNameType.Dns)throw new Exception("Invalid source origin");
            target=uri.GetLeftPart(UriPartial.Authority)+"/";
            if(diagnostic&&target!="https://example.com/")throw new Exception("Invalid diagnostic origin");
            if(diagnostic&&(!Int32.TryParse(browserInput,out canaryPort)||
                (canaryPort!=0&&(canaryPort<49152||canaryPort>65535))))throw new Exception("Invalid diagnostic canary");
        }
        string profile="LVL.Source."+Guid.NewGuid().ToString("N");
        IntPtr sid=IntPtr.Zero,job=IntPtr.Zero;
        string browserLog=null;
        ProcInfo relay=new ProcInfo(),chrome=new ProcInfo();
        using(var stop=new CancellationTokenSource()) {
            try {
                int hr=CreateAppContainerProfile(profile,profile,"Disposable LVL source verification",IntPtr.Zero,0,out sid);
                if(hr<0)Marshal.ThrowExceptionForHR(hr);
                var identity=new SecurityIdentifier(sid);
                IntPtr folder;
                hr=GetAppContainerFolderPath(identity.Value,out folder);
                if(hr<0)Marshal.ThrowExceptionForHR(hr);
                string root=Path.Combine(Marshal.PtrToStringUni(folder),"LocalState","session");CoTaskMemFree(folder);
                Directory.CreateDirectory(root);
                string relayExe=Path.Combine(root,"LVL-SourceRelay.exe");
                File.Copy(Process.GetCurrentProcess().MainModule.FileName,relayExe,false);
                var acl=File.GetAccessControl(relayExe);
                acl.AddAccessRule(new FileSystemAccessRule(identity,FileSystemRights.ReadAndExecute,AccessControlType.Allow));
                File.SetAccessControl(relayExe,acl);
                var pipeAcl=PipeAcl(identity);
                string controlName="lvl-source-control-"+Guid.NewGuid().ToString("N"),dataName="lvl-source-data-"+Guid.NewGuid().ToString("N");
                job=NewJob();
                if(diagnostic) {
                    using(var probeIn=new AnonymousPipeServerStream(PipeDirection.Out,HandleInheritability.Inheritable))
                    using(var probeOut=new AnonymousPipeServerStream(PipeDirection.In,HandleInheritability.Inheritable)) {
                        string r=probeIn.GetClientHandleAsString(),w=probeOut.GetClientHandleAsString();
                        var probe=StartRestricted(relayExe,"--pipe-probe "+r+" "+w,sid,job,root,new[]{new IntPtr(Int64.Parse(r)),new IntPtr(Int64.Parse(w))});
                        try {
                            probeIn.DisposeLocalCopyOfClientHandle();probeOut.DisposeLocalCopyOfClientHandle();
                            probeIn.WriteByte(71);probeIn.Flush();
                            if(WaitForSingleObject(probe.Process,3000)!=0)throw new Exception("Inherited pipe probe timed out");
                            if(probeOut.ReadByte()!=72)throw new Exception("Inherited pipe probe failed");
                            Console.Error.WriteLine("Restricted inherited pipe round trip passed");
                        } finally {CloseHandle(probe.Process);}
                    }
                }
                int relayPort;
                using(var control=NewPipe(controlName,pipeAcl,1)) {
                    var waiting=control.BeginWaitForConnection(null,null);
                    relay=StartRestricted(relayExe,"--relay "+controlName+" "+dataName,sid,job,root,new IntPtr[0]);
                    if(!waiting.AsyncWaitHandle.WaitOne(5000))throw new Exception("Source relay readiness timed out");
                    control.EndWaitForConnection(waiting);
                    if(!IsRelayClient(control,relay.Pid))throw new Exception("Wrong relay pipe owner");
                    byte[] bytes=new byte[4];int length=0;
                    while(length<4){int n=control.Read(bytes,length,4-length);if(n==0)throw new EndOfStreamException();length+=n;}
                    relayPort=BitConverter.ToInt32(bytes,0);
                    if(relayPort<1||relayPort>65535)throw new Exception("Invalid relay port");
                }
                int networkAdmitted=mode=="webview-probe"||manual?0:1;
                for(int i=0;i<MaxTunnels;i++) {
                    // Every pipe listener accepts only the exact native relay PID.
                    var ignored=BrokerLoop(dataName,pipeAcl,relay.Pid,port,password,stop.Token,()=>Volatile.Read(ref networkAdmitted)==1);
                }
                if(mode=="relay-probe") {
                    var probe=StartRestricted(relayExe,"--relay-probe "+relayPort,sid,job,root,new IntPtr[0]);
                    try {
                        if(WaitForSingleObject(probe.Process,20000)!=0)throw new Exception("Relay probe timed out");
                        uint code;if(!GetExitCodeProcess(probe.Process,out code))throw new Win32Exception();
                        Console.WriteLine("{\"native\":\"relay-probe\",\"exitCode\":"+code+"}");Console.Out.Flush();
                        return code==0?0:1;
                    } finally {CloseHandle(probe.Process);}
                }
                if(mode=="webview-probe"||manual) {
                    string parent=Path.GetDirectoryName(Process.GetCurrentProcess().MainModule.FileName);
                    string probeDir=Path.Combine(root,"webview");
                    Directory.CreateDirectory(probeDir);
                    string worker=manual?"LVL-SourceWebView.exe":"LVL-SourceWebViewProbe.exe";
                    foreach(string name in new[]{worker,"Microsoft.Web.WebView2.Core.dll","Microsoft.Web.WebView2.WinForms.dll","WebView2Loader.dll"}) {
                        string dest=Path.Combine(probeDir,name);
                        File.Copy(Path.Combine(parent,name),dest,false);
                        var fileAcl=File.GetAccessControl(dest);
                        fileAcl.AddAccessRule(new FileSystemAccessRule(identity,FileSystemRights.ReadAndExecute,AccessControlType.Allow));
                        File.SetAccessControl(dest,fileAcl);
                    }
                    string witnessName="lvl-source-witness-"+Guid.NewGuid().ToString("N");
                    string commandName="lvl-source-session-"+Guid.NewGuid().ToString("N");
                    using(var witness=NewPipe(witnessName,pipeAcl,1))
                    using(var command=session?NewPipe(commandName,pipeAcl,1):null) {
                        var waiting=witness.BeginWaitForConnection(null,null);
                        var commandWaiting=session?command.BeginWaitForConnection(null,null):null;
                        string workerArgs=relayPort+" "+witnessName;
                        if(manual)workerArgs+=" "+Convert.ToBase64String(Encoding.UTF8.GetBytes(target))+" "+(diagnostic?"probe":"manual");
                        if(session)workerArgs+=" "+commandName;
                        if(manual&&diagnostic&&canaryPort!=0)workerArgs+=" canary-"+canaryPort;
                        var probe=StartRestricted(Path.Combine(probeDir,worker),workerArgs,sid,job,root,new IntPtr[0]);
                        try {
                            // EOF and STOP both retire a user-owned session, including
                            // an owner crash or a cancellation during witness startup.
                            // The watcher only disposes the pipe; the main thread retains
                            // sole responsibility for native job handles and retirement.
                            int cancelled=0;
                            Action cancel=()=>{
                                Interlocked.Exchange(ref cancelled,1);
                                Volatile.Write(ref networkAdmitted,0);
                                try{witness.Dispose();}catch{}
                                if(command!=null)try{command.Dispose();}catch{}
                            };
                            if(manual) {
                                var watchInput=Task.Run(()=>{
                                    try {
                                        string line;
                                        while((line=Console.ReadLine())!=null&&line!="STOP") {
                                            if(!session||!command.IsConnected||line.Length>131072||
                                                !line.StartsWith("REQUEST ",StringComparison.Ordinal))throw new Exception("Invalid source request frame");
                                            byte[] bytes=Encoding.ASCII.GetBytes(line+"\n");
                                            command.Write(bytes,0,bytes.Length);command.Flush();
                                        }
                                    }catch{}finally{cancel();}
                                });
                            }
                            if(!waiting.AsyncWaitHandle.WaitOne(5000))throw new Exception("WebView witness did not connect");
                            witness.EndWaitForConnection(waiting);
                            if(!IsRelayClient(witness,probe.Pid))throw new Exception("Wrong WebView witness owner");
                            if(session) {
                                if(!commandWaiting.AsyncWaitHandle.WaitOne(5000))throw new Exception("Source session command pipe did not connect");
                                command.EndWaitForConnection(commandWaiting);
                                if(!IsRelayClient(command,probe.Pid))throw new Exception("Wrong source command owner");
                                var replies=Task.Run(()=>{try{ForwardSourceReplies(command);}catch{cancel();}});
                            }
                            var deadline=Stopwatch.StartNew();
                            VerifyWebViewProcesses(witness,job,sid,()=>Volatile.Write(ref networkAdmitted,1),deadline);
                            if(manual) {
                                Console.WriteLine("{\"native\":\"check-ready\"}");Console.Out.Flush();
                                var lifetime=Stopwatch.StartNew();
                                while(lifetime.ElapsedMilliseconds<300000&&Volatile.Read(ref cancelled)==0) {
                                    try {
                                        VerifyWebViewProcesses(witness,job,sid,()=>{},Stopwatch.StartNew(),diagnostic);
                                    } catch(EndOfStreamException) {
                                        if(WaitForSingleObject(probe.Process,5000)!=0)throw new Exception("WebView check did not close");
                                        uint result;if(!GetExitCodeProcess(probe.Process,out result))throw new Win32Exception();
                                        Console.WriteLine("{\"native\":\"check-result\",\"exitCode\":"+result+"}");Console.Out.Flush();
                                        return result==0?0:2;
                                    } catch {
                                        if(Volatile.Read(ref cancelled)!=0)return 2;
                                        throw;
                                    }
                                }
                                return 2;
                            }
                            VerifyWebViewProcesses(witness,job,sid,()=>{},deadline);
                            if(WaitForSingleObject(probe.Process,5000)!=0)throw new Exception("WebView2 probe did not close");
                            uint code;if(!GetExitCodeProcess(probe.Process,out code))throw new Win32Exception();
                            Console.WriteLine("{\"native\":\"webview-probe\",\"exitCode\":"+code+"}");Console.Out.Flush();
                            return code==0?0:1;
                        } finally {CloseHandle(probe.Process);}
                    }
                }
                using(var commands=new AnonymousPipeServerStream(PipeDirection.Out,HandleInheritability.Inheritable))
                using(var replies=new AnonymousPipeServerStream(PipeDirection.In,HandleInheritability.Inheritable)) {
                    string read=commands.GetClientHandleAsString(),write=replies.GetClientHandleAsString();
                    string browserProfile=Path.Combine(root,"browser");Directory.CreateDirectory(browserProfile);
                    if(diagnostic)browserLog=Path.Combine(root,"browser.log");
                    string args="--remote-debugging-pipe --remote-debugging-io-pipes="+read+","+write+
                        " --user-data-dir="+Quote(browserProfile)+" --no-first-run --no-default-browser-check --disable-extensions"+
                        " --disable-background-networking --disable-component-update --disable-sync --disable-quic"+
                        " --proxy-server=http://127.0.0.1:"+relayPort+" --proxy-bypass-list="+Quote("<-loopback")+
                        (mode=="headless"?" --headless=new --disable-gpu --enable-automation --enable-logging --vmodule=remote_debugging_server=1,devtools_pipe_handler=1 --log-file="+Quote(browserLog):" --app=about:blank")+" about:blank";
                    chrome=StartRestricted(browser,args,sid,job,root,new[]{new IntPtr(Int64.Parse(read)),new IntPtr(Int64.Parse(write))});
                    commands.DisposeLocalCopyOfClientHandle();replies.DisposeLocalCopyOfClientHandle();
                    Console.WriteLine("{\"native\":\"ready\",\"browserPid\":"+chrome.Pid+",\"relayPid\":"+relay.Pid+"}");Console.Out.Flush();
                    // Console.In's synchronized reader and anonymous pipes
                    // may complete ReadLineAsync synchronously on Framework.
                    // Run both directions independently so an idle command
                    // reader cannot prevent the first browser reply.
                    var input=Task.Run(()=>ForwardCommands(commands,diagnostic));
                    var output=Task.Run(()=>ForwardReplies(replies,diagnostic));
                    var ended=Task.Run(()=>{
                        WaitForSingleObject(chrome.Process,0xffffffff);
                        uint code;
                        if(diagnostic&&GetExitCodeProcess(chrome.Process,out code))Console.Error.WriteLine("Browser exit code: "+code);
                    });
                    var first=Task.WhenAny(input,output,ended).GetAwaiter().GetResult();
                    first.GetAwaiter().GetResult();
                }
                return 0;
            } finally {
                stop.Cancel();
                bool jobDrained=job==IntPtr.Zero;
                if(job!=IntPtr.Zero){
                    try{jobDrained=RetireJob(job);}finally{CloseHandle(job);}
                }
                foreach(var proc in new[]{chrome,relay})if(proc.Process!=IntPtr.Zero){WaitForSingleObject(proc.Process,3000);CloseHandle(proc.Process);}
                if(diagnostic&&browserLog!=null&&File.Exists(browserLog)){
                    try{
                        int count=0;
                        foreach(var line in File.ReadLines(browserLog)) {
                            if(line.IndexOf("devtools",StringComparison.OrdinalIgnoreCase)<0&&line.IndexOf("remote_debugging",StringComparison.OrdinalIgnoreCase)<0&&line.IndexOf("ERROR",StringComparison.OrdinalIgnoreCase)<0)continue;
                            if(++count>40)break;
                            Console.Error.WriteLine(line.Substring(0,Math.Min(300,line.Length)));
                        }
                    }catch{}
                }
                if(sid!=IntPtr.Zero){
                    FreeSid(sid);int result=DeleteAppContainerProfile(profile);
                    for(int attempt=0;result!=0&&jobDrained&&attempt<8;attempt++){
                        Thread.Sleep(250);result=DeleteAppContainerProfile(profile);
                    }
                    Console.WriteLine("{\"native\":\"closed\",\"jobDrained\":"+(jobDrained?"true":"false")+",\"profileRemoved\":"+(result==0?"true":"false")+",\"profileResult\":"+result+"}");Console.Out.Flush();
                    if(result!=0)Console.Error.WriteLine("Disposable profile cleanup failed: "+profile);
                }
            }
        }
    }
    static int Main(string[] args) {
        try {
            if(args.Length==3&&args[0]=="--relay")return Relay(args[1],args[2]);
            if(args.Length==3&&args[0]=="--pipe-probe")return PipeProbe(args[1],args[2]);
            if(args.Length==2&&args[0]=="--relay-probe")return RelayProbe(args[1]);
            if(args.Length==1&&args[0]=="--owner")return Owner();
            return 2;
        } catch(Exception error){Console.Error.WriteLine("Source sandbox: "+error.GetType().Name+" "+error.Message);return 1;}
    }
}

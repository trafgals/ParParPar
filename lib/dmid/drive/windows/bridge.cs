// Shows a volume as a drive on Windows, with the help of WinFsp:
// WinFsp - Windows File System Proxy, Copyright (C) Bill Zissimopoulos,
// https://github.com/winfsp/winfsp
//
// This program knows nothing about what is in the drive. It asks Node.js (../windows.js)
// for everything, over its standard input and output:
//
//   question  length (4 bytes, of what follows), number (4), kind (1), and what belongs to it
//   answer    length (4), number (4), status (1), and the result
//
// All numbers are little-endian. Texts are UTF-8, with a length of 4 bytes before them.
// A node is: id (1 byte length, bytes), folder (1), size (8), time (8, as Windows counts), number (8).
//
// Windows itself brings the compiler for it (csc.exe of .NET Framework 4), which knows C# 5 only.

using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using Fsp;
using VolumeInfo = Fsp.Interop.VolumeInfo;
using FileInfo = Fsp.Interop.FileInfo;
using NotifyInfo = Fsp.Interop.NotifyInfo;
using NotifyAction = Fsp.Interop.NotifyAction;
using NotifyFilter = Fsp.Interop.NotifyFilter;

static class Kind {
	public const byte Find = 1, List = 2, Read = 3, Totals = 4, Mounted = 5, Failed = 6;
}
static class Status {
	public const byte Ok = 0, NotFound = 1, Error = 2, NotAFolder = 3, Gone = 4;
}

class Node {
	public byte[] Id;
	public bool Folder;
	public ulong Size, Time, Number;

	public FileInfo Info() {
		FileInfo info = default(FileInfo);
		info.FileAttributes = (uint)(Folder ? FileAttributes.Directory | FileAttributes.ReadOnly : FileAttributes.ReadOnly);
		info.FileSize = Folder ? 0 : Size;
		info.AllocationSize = (info.FileSize + 4095) / 4096 * 4096;
		info.CreationTime = info.LastAccessTime = info.LastWriteTime = info.ChangeTime = Time;
		info.IndexNumber = Number;
		return info;
	}
}

class Entry {
	public string Name;
	public Node Node;
	public ulong Next;
}

// An open file or folder
class Handle {
	public Node Node;
	// Of a folder: what was read of it last. Windows asks for the entries after a name, which
	// is nearly always the last one that it got.
	public List<Entry> Entries;
	public ulong Next, Version;
	public bool End;
}

class Answer {
	public byte Status;
	public byte[] Data;
	public int At;

	public byte Byte() { return Data[At++]; }
	public uint UInt() { At += 4; return BitConverter.ToUInt32(Data, At - 4); }
	public ulong ULong() { At += 8; return BitConverter.ToUInt64(Data, At - 8); }
	public byte[] Bytes(int n) {
		byte[] b = new byte[n];
		Buffer.BlockCopy(Data, At, b, 0, n);
		At += n;
		return b;
	}
	public string Text() {
		int n = (int)UInt();
		At += n;
		return Encoding.UTF8.GetString(Data, At - n, n);
	}
	public Node Node() {
		Node n = new Node();
		n.Id = Bytes(Byte());
		n.Folder = Byte() != 0;
		n.Size = ULong();
		n.Time = ULong();
		n.Number = ULong();
		return n;
	}
}

class Question {
	MemoryStream data = new MemoryStream();
	public readonly byte Kind;
	public Question(byte kind) { Kind = kind; }
	public Question Add(uint n) { data.Write(BitConverter.GetBytes(n), 0, 4); return this; }
	public Question Add(ulong n) { data.Write(BitConverter.GetBytes(n), 0, 8); return this; }
	public Question Add(string s) { byte[] b = Encoding.UTF8.GetBytes(s); Add((uint)b.Length); data.Write(b, 0, b.Length); return this; }
	public Question Add(Node n) { data.WriteByte((byte)n.Id.Length); data.Write(n.Id, 0, n.Id.Length); return this; }
	public byte[] Bytes() { return data.ToArray(); }
}

// The connection to Node.js
class Partner {
	readonly Stream input = Console.OpenStandardInput(), output = Console.OpenStandardOutput();
	readonly Dictionary<uint, Action<Answer>> waiting = new Dictionary<uint, Action<Answer>>();
	uint last;
	bool closed;

	// Calls `then` with the answer, from another thread, or right away if there is nobody to ask.
	public void Ask(Question question, Action<Answer> then) {
		byte[] rest = question.Bytes(), message = new byte[9 + rest.Length];
		uint number;
		lock(waiting) {
			if(closed) number = 0;
			else {
				do number = ++last; while(number == 0 || waiting.ContainsKey(number));
				waiting[number] = then;
			}
		}
		if(number == 0) {
			then(Lost());
			return;
		}
		BitConverter.GetBytes((uint)(5 + rest.Length)).CopyTo(message, 0);
		BitConverter.GetBytes(number).CopyTo(message, 4);
		message[8] = question.Kind;
		rest.CopyTo(message, 9);
		try {
			lock(output) {
				output.Write(message, 0, message.Length);
				output.Flush();
			}
		} catch(IOException) { Close(); }
	}
	static Answer Lost() { return new Answer { Status = Status.Error, Data = new byte[0] }; }

	public Answer Ask(Question question) {
		Answer answer = null;
		using(ManualResetEventSlim done = new ManualResetEventSlim()) {
			Ask(question, a => { answer = a; done.Set(); });
			done.Wait();
		}
		return answer;
	}

	bool Fill(byte[] into) {
		for(int at = 0; at < into.Length;) {
			int n = input.Read(into, at, into.Length - at);
			if(n <= 0) return false;
			at += n;
		}
		return true;
	}
	// Reads answers until Node.js closes the connection, which means that the drive has to go.
	public void Listen() {
		byte[] head = new byte[9];
		try {
			while(Fill(head)) {
				Answer answer = new Answer { Status = head[8], Data = new byte[BitConverter.ToUInt32(head, 0) - 5] };
				if(!Fill(answer.Data)) break;
				uint number = BitConverter.ToUInt32(head, 4);
				Action<Answer> then;
				if(number == 0) {
					// Not here: windows ask at once about what has changed, and get no answer before this is done
					if(Changed != null) ThreadPool.QueueUserWorkItem(x => Changed((Answer)x), answer);
					continue;
				}
				lock(waiting) {
					if(!waiting.TryGetValue(number, out then)) continue;
					waiting.Remove(number);
				}
				then(answer);
			}
		} catch(IOException) {}
		Close();
	}
	public event Action<Answer> Changed;

	void Close() {
		List<Action<Answer>> left;
		lock(waiting) {
			closed = true;
			left = new List<Action<Answer>>(waiting.Values);
			waiting.Clear();
		}
		foreach(Action<Answer> then in left) then(Lost());
	}
}

class Drive : FileSystemBase {
	const int PageSize = 1000;
	readonly Partner partner;
	readonly string label, fileSystem;
	readonly byte[] security;
	FileSystemHost host;

	public Drive(Partner partner, string label, string fileSystem) {
		this.partner = partner;
		this.label = label;
		this.fileSystem = fileSystem;
		// Whoever mounted it can read it, and Windows itself: virus scanners run as that.
		string user = WindowsIdentity.GetCurrent().User.Value;
		RawSecurityDescriptor descriptor = new RawSecurityDescriptor("O:" + user + "G:" + user + "D:P(A;;FRFX;;;" + user + ")(A;;FRFX;;;SY)(A;;FRFX;;;BA)");
		security = new byte[descriptor.BinaryLength];
		descriptor.GetBinaryForm(security, 0);
	}

	static int Code(byte status) {
		switch(status) {
			case Status.Ok: return STATUS_SUCCESS;
			case Status.NotFound: return STATUS_OBJECT_NAME_NOT_FOUND;
			case Status.NotAFolder: return STATUS_OBJECT_PATH_NOT_FOUND;
			case Status.Gone: return STATUS_FILE_INVALID;
			default: return STATUS_IO_DEVICE_ERROR;
		}
	}

	public override int Init(object host0) {
		host = (FileSystemHost)host0;
		host.SectorSize = 4096;
		host.SectorsPerAllocationUnit = 1;
		host.MaxComponentLength = 255;
		host.FileInfoTimeout = 5000;
		host.CaseSensitiveSearch = false;
		host.CasePreservedNames = true;
		host.UnicodeOnDisk = true;
		host.PersistentAcls = false;
		host.VolumeCreationTime = (ulong)DateTime.UtcNow.ToFileTimeUtc();
		host.VolumeSerialNumber = 0x444d4944; // "DMID"
		host.FileSystemName = fileSystem;
		return STATUS_SUCCESS;
	}

	public override int ExceptionHandler(Exception e) {
		Console.Error.WriteLine(e);
		return STATUS_IO_DEVICE_ERROR;
	}

	public override int GetVolumeInfo(out VolumeInfo info) {
		info = default(VolumeInfo);
		Answer a = partner.Ask(new Question(Kind.Totals));
		if(a.Status == Status.Ok) info.TotalSize = a.ULong();
		info.SetVolumeLabel(label);
		return STATUS_SUCCESS;
	}

	int Find(string path, out Node node) {
		node = null;
		Answer a = partner.Ask(new Question(Kind.Find).Add(path));
		if(a.Status == Status.Ok) node = a.Node();
		return Code(a.Status);
	}

	public override int GetSecurityByName(string path, out uint attributes, ref byte[] descriptor) {
		Node node;
		int code = Find(path, out node);
		attributes = 0;
		if(code < 0) return code;
		attributes = node.Info().FileAttributes;
		if(descriptor != null) descriptor = security;
		return STATUS_SUCCESS;
	}
	public override int GetSecurity(object node, object handle, ref byte[] descriptor) {
		descriptor = security;
		return STATUS_SUCCESS;
	}

	// FILE_DIRECTORY_FILE and FILE_NON_DIRECTORY_FILE, STATUS_NOT_A_DIRECTORY and STATUS_FILE_IS_A_DIRECTORY of Windows
	const uint OnlyFolder = 0x1, OnlyFile = 0x40;
	const int NotAFolder = unchecked((int)0xC0000103), IsAFolder = unchecked((int)0xC00000BA);

	public override int Open(string path, uint options, uint access, out object node0, out object handle, out FileInfo info, out string normalized) {
		Node node;
		int code = Find(path, out node);
		node0 = null;
		handle = null;
		normalized = null;
		info = default(FileInfo);
		if(code < 0) return code;
		if((options & FILE_DELETE_ON_CLOSE) != 0) return STATUS_MEDIA_WRITE_PROTECTED;
		// Whoever wants a folder cannot do anything with a file, and the other way round.
		if((options & OnlyFolder) != 0 && !node.Folder) return NotAFolder;
		if((options & OnlyFile) != 0 && node.Folder) return IsAFolder;
		handle = new Handle { Node = node };
		info = node.Info();
		return STATUS_SUCCESS;
	}
	public override int GetFileInfo(object node, object handle, out FileInfo info) {
		info = ((Handle)handle).Node.Info();
		return STATUS_SUCCESS;
	}

	public override int Read(object node, object handle, IntPtr buffer, ulong offset, uint length, out uint transferred) {
		Node file = ((Handle)handle).Node;
		transferred = 0;
		if(offset >= file.Size) return STATUS_END_OF_FILE;
		// This can take a while, and there are only a few threads. So they do not wait for it.
		ulong hint = host.GetOperationRequestHint();
		partner.Ask(new Question(Kind.Read).Add(file).Add(offset).Add((uint)Math.Min(length, file.Size - offset)), a => {
			int code = Code(a.Status);
			uint n = 0;
			if(code == STATUS_SUCCESS) {
				n = Math.Min((uint)a.Data.Length, length);
				Marshal.Copy(a.Data, 0, buffer, (int)n);
			}
			host.SendReadResponse(hint, code, n);
		});
		return STATUS_PENDING;
	}

	// Reads the next entries of a folder. keep: whether those that are there already are still needed
	int More(Handle handle, bool keep) {
		Answer a = partner.Ask(new Question(Kind.List).Add(handle.Node).Add(handle.Next).Add((uint)PageSize).Add(handle.Version));
		if(a.Status != Status.Ok) return Code(a.Status);
		if(!keep || handle.Entries == null) handle.Entries = new List<Entry>();
		handle.Version = a.ULong();
		handle.End = a.Byte() != 0;
		for(uint n = a.UInt(); n > 0; n--) {
			Entry e = new Entry { Name = a.Text(), Next = a.ULong(), Node = a.Node() };
			handle.Entries.Add(e);
			handle.Next = e.Next;
		}
		return STATUS_SUCCESS;
	}

	public override int ReadDirectory(object node, object handle, string pattern, string marker, IntPtr buffer, uint length, out uint transferred) {
		lock(handle) {
			error = STATUS_SUCCESS;
			int code = SeekableReadDirectory(node, handle, pattern, marker, buffer, length, out transferred);
			return error < 0 ? error : code;
		}
	}
	// ReadDirectoryEntry cannot return one.
	[ThreadStatic] static int error;

	public override bool ReadDirectoryEntry(object node, object handle0, string pattern, string marker, ref object context, out string name, out FileInfo info) {
		Handle handle = (Handle)handle0;
		int index;
		name = null;
		info = default(FileInfo);
		if(context == null) {
			index = marker == null || handle.Entries == null ? -1 : handle.Entries.FindLastIndex(e => e.Name == marker);
			if(marker == null || index < 0) {
				// From the start, or from somewhere that is not known any more
				handle.Next = 0;
				handle.End = false;
				if((error = More(handle, false)) < 0) return false;
				index = -1;
				while(marker != null && (index = handle.Entries.FindLastIndex(e => e.Name == marker)) < 0) {
					if(handle.End) return false;
					if((error = More(handle, false)) < 0) return false;
				}
			}
			index++;
			if(index > 0) { // what comes before is not needed again
				handle.Entries.RemoveRange(0, index - 1);
				index = 1;
			}
		} else index = (int)context;
		if(index >= handle.Entries.Count) {
			if(handle.End) return false;
			if((error = More(handle, true)) < 0) return false;
			if(index >= handle.Entries.Count) return false;
		}
		Entry entry = handle.Entries[index];
		context = index + 1;
		name = entry.Name;
		info = entry.Node.Info();
		return true;
	}

	// Nothing can be changed.
	public override int Create(string path, uint options, uint access, uint attributes, byte[] descriptor, ulong size, out object node, out object handle, out FileInfo info, out string normalized) {
		node = handle = null;
		info = default(FileInfo);
		normalized = null;
		return STATUS_MEDIA_WRITE_PROTECTED;
	}
	public override int Overwrite(object node, object handle, uint attributes, bool replace, ulong size, out FileInfo info) {
		info = default(FileInfo);
		return STATUS_MEDIA_WRITE_PROTECTED;
	}
	public override int Write(object node, object handle, IntPtr buffer, ulong offset, uint length, bool toEnd, bool constrained, out uint transferred, out FileInfo info) {
		transferred = 0;
		info = default(FileInfo);
		return STATUS_MEDIA_WRITE_PROTECTED;
	}
	public override int SetBasicInfo(object node, object handle, uint attributes, ulong created, ulong accessed, ulong written, ulong changed, out FileInfo info) {
		info = default(FileInfo);
		return STATUS_MEDIA_WRITE_PROTECTED;
	}
	public override int SetFileSize(object node, object handle, ulong size, bool allocation, out FileInfo info) {
		info = default(FileInfo);
		return STATUS_MEDIA_WRITE_PROTECTED;
	}
	public override int CanDelete(object node, object handle, string path) { return STATUS_MEDIA_WRITE_PROTECTED; }
	public override int Rename(object node, object handle, string path, string to, bool replace) { return STATUS_MEDIA_WRITE_PROTECTED; }
	public override int SetSecurity(object node, object handle, AccessControlSections sections, byte[] descriptor) { return STATUS_MEDIA_WRITE_PROTECTED; }

	// Something was added to the topmost folder or removed from it: windows that show it get to know.
	public void Notice(Answer a) {
		List<NotifyInfo> all = new List<NotifyInfo>();
		for(uint n = a.UInt(); n > 0; n--) {
			bool added = a.Byte() != 0;
			all.Add(new NotifyInfo { FileName = "\\" + a.Text(), Action = added ? NotifyAction.Added : NotifyAction.Removed, Filter = NotifyFilter.ChangeDirName });
		}
		if(host.NotifyBegin(1000) != STATUS_SUCCESS) return;
		host.Notify(all.ToArray());
		host.NotifyEnd();
	}
}

static class Program {
	// Arguments: drive letter ("X:", or "*" for a free one), name of the drive, share ("\server\name")
	static int Main(string[] arguments) {
		AppDomain.CurrentDomain.AssemblyResolve += (sender, e) => {
			if(!e.Name.StartsWith("winfsp-msil,")) return null;
			string folder = Environment.GetEnvironmentVariable("DMID_WINFSP");
			return folder == null ? null : Assembly.LoadFrom(Path.Combine(folder, "winfsp-msil.dll"));
		};
		return Run(arguments);
	}

	// Apart from Main, because this can only be loaded once the above is in place.
	static int Run(string[] arguments) {
		Partner partner = new Partner();
		Drive drive = new Drive(partner, arguments[1], "DMID");
		FileSystemHost host = new FileSystemHost(drive);
		host.Prefix = arguments[2];
		Thread listener = new Thread(partner.Listen);
		listener.IsBackground = true;
		partner.Changed += drive.Notice;
		listener.Start();
		int code = host.MountEx(arguments[0] == "*" ? null : arguments[0], 16);
		if(code < 0) {
			partner.Ask(new Question(Kind.Failed).Add((uint)code));
			return 1;
		}
		partner.Ask(new Question(Kind.Mounted).Add(host.MountPoint()), a => {});
		listener.Join(); // until Node.js closes the connection, or is gone
		host.Unmount();
		return 0;
	}
}
